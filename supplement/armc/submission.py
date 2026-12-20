"""BU offline preflight. All network calls are explicit GETs to GitHub."""
import argparse
from datetime import datetime, timezone
import json
import os
import re
import subprocess
import sys

OPERATIONS = {
    "issue_create": ("issues.opened",),
    "issue_comment": ("issue_comment.created",),
    "issue_edit": ("issues.edited",),
    "pr_review": ("pull_request_review.submitted",),
    "label_change": ("issues.labeled/unlabeled", "pull_request.labeled/unlabeled"),
    "branch_create": ("create",),
    "push": ("push",),
    "draft_pr_create": ("pull_request.opened",),
    "draft_release": ("pull_request.ready_for_review",),
    "pr_update": ("pull_request.edited/synchronize", "push"),
    "merge_main": ("pull_request.closed", "push"),
    "workflow_dispatch": ("workflow_dispatch",),
    "release_create": ("release", "create"),
    "pages_publish": ("page_build", "deployment_status"),
    "repository_setting": ("repository",),
}
HELD = {
    "merge_main", "workflow_dispatch", "release_create", "pages_publish",
    "repository_setting", "draft_release",
}
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*")
SHA = re.compile(r"[0-9a-f]{40}")
BODY = re.compile(r"[0-9a-f]{64}")
CHECKS = (
    "actions", "webhooks", "github_apps", "external_services", "automatic_publish",
    "billing", "permissions", "concurrent_changes",
)


def now():
    return datetime.now(timezone.utc)


def get(path, paged=False):
    args = ["gh", "api", "--hostname", "github.com", "--method", "GET"]
    if paged:
        args += ["--paginate", "--slurp"]
    try:
        result = subprocess.run(
            args + [path], capture_output=True, text=True, timeout=25,
            env={**os.environ, "GH_PROMPT_DISABLED": "1"},
        )
        if result.returncode:
            status = re.search(r"HTTP (\d{3})", result.stderr)
            return {"status": "UNKNOWN", "reason": status[0] if status else "GET unavailable"}
        return {"status": "OBSERVED", "value": json.loads(result.stdout)}
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return {"status": "UNKNOWN", "reason": "GET unavailable"}


def summarize(result, summarize_value):
    if result["status"] != "OBSERVED":
        return result
    try:
        return {"status": "OBSERVED", "value": summarize_value(result["value"])}
    except (AttributeError, KeyError, TypeError, ValueError):
        return {"status": "UNKNOWN", "reason": "unexpected response"}


def fields(value, keys):
    return {key: value.get(key) for key in keys}


def items(pages, key=None):
    for page in pages:
        yield from page[key] if key else page


def inspect(repo, issue):
    prefix = f"repos/{repo}"
    result = {"repository": repo, "observed_at_start": now().isoformat(), "observations": {}}
    requests = {
        "repository": ("", False, lambda v: fields(v, ("id", "default_branch", "visibility", "permissions"))),
        "main": ("/branches/main", False, lambda v: {"sha": v["commit"]["sha"], "protected": v.get("protected")}),
        "workflows": ("/actions/workflows?per_page=100", True, lambda v: [
            fields(row, ("id", "path", "state")) for row in items(v, "workflows")
        ]),
        "recent_runs": ("/actions/runs?per_page=25", False, lambda v: [
            fields(row, ("id", "event", "head_sha", "status", "conclusion", "run_attempt")) for row in v["workflow_runs"]
        ]),
        "hooks": ("/hooks?per_page=100", True, lambda v: [
            fields(row, ("id", "active", "events")) for row in items(v)
        ]),
        "environments": ("/environments?per_page=100", True, lambda v: [
            fields(row, ("name", "deployment_branch_policy")) for row in items(v, "environments")
        ]),
        "pages": ("/pages", False, lambda v: fields(v, ("status", "build_type", "source"))),
        "main_rules": ("/rules/branches/main?per_page=100", True, lambda v: [
            fields(row, ("type", "ruleset_id", "ruleset_source_type")) for row in items(v)
        ]),
    }
    if issue is not None:
        requests["issue"] = (f"/issues/{issue}", False, lambda v: fields(
            v, ("id", "number", "state", "locked", "updated_at", "comments")
        ))
    for key, (path, paged, summarize_value) in requests.items():
        result["observations"][key] = summarize(get(prefix + path, paged), summarize_value)
    result["observed_at_end"] = now().isoformat()
    result["coverage"] = "Partial. Event consumers, wildcard subscriptions, and account billing require independent evidence."
    return result


def _fresh(value, at, age_limit):
    try:
        measured = datetime.fromisoformat(value)
        return measured.tzinfo is not None and 0 <= (at - measured).total_seconds() <= age_limit
    except (TypeError, ValueError, OverflowError):
        return False


def _decide(data, at):
    if data.get("mode") != "synthetic":
        return "NOT_TESTED", "実サービスの操作許可判定は未接続"
    request = data["request"]
    operation = request["operation"]
    if operation in HELD:
        return "DENIED", "この開発便では操作禁止"
    if operation not in OPERATIONS:
        return "UNKNOWN", "操作分類が未確認"
    if not (REPO.fullmatch(request["repository"]) and SHA.fullmatch(request["head"])
            and BODY.fullmatch(request["content_sha256"])
            and all(isinstance(request[key], str) and request[key].strip()
                    for key in ("actor", "target", "operation_id"))
            and type(request["configuration_generation"]) is int
            and request["configuration_generation"] > 0):
        return "HOLD", "対象固定情報が不十分"
    approval = data["approval"]
    if approval.get("request") != request or not approval.get("id") or approval.get("state") != "approved":
        return "HOLD", "承認と操作対象の照合が未成立"
    expires_at = datetime.fromisoformat(approval["expires_at"])
    if expires_at.tzinfo is None or not at < expires_at:
        return "HOLD", "承認が期限切れまたは時刻帯不明"
    earlier, current = data["before"], data["current"]
    if any(snapshot.get("request") != request for snapshot in (earlier, current)):
        return "HOLD", "観測対象が一致しない"
    if not all(_fresh(snapshot.get("observed_at"), at, 120) for snapshot in (earlier, current)):
        return "HOLD", "観測時刻が不明または期限外"
    if datetime.fromisoformat(current["observed_at"]) <= datetime.fromisoformat(earlier["observed_at"]):
        return "HOLD", "直前の再観測が未成立"
    if current.get("checks") != earlier.get("checks"):
        return "HOLD", "観測間に副作用根拠が変化"
    for check in CHECKS:
        entry = current.get("checks", {}).get(check, {})
        if entry.get("status") != "verified_no_effect" or not entry.get("evidence_id"):
            return "HOLD", f"{check} の副作用または証拠が未確定"
    return "ALLOWED", "隔離入力に対する判定のみ。実サービス操作アダプター無効"


def decide(data, at):
    """Treat malformed inputs and missing evidence as a fail-closed result."""
    try:
        return _decide(data, at)
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
        return "HOLD", "判定入力が欠損または形式不正"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    probe = sub.add_parser("inspect")
    probe.add_argument("repository")
    probe.add_argument("--issue", type=int)
    decision = sub.add_parser("decide")
    decision.add_argument("input", type=argparse.FileType("r", encoding="utf-8"))
    args = parser.parse_args()
    if args.command == "inspect":
        if not REPO.fullmatch(args.repository) or args.issue is not None and args.issue < 1:
            parser.error("repository format or issue number is invalid")
        value = inspect(args.repository, args.issue)
    else:
        try:
            record = json.load(args.input)
        except ValueError:
            record = None
        state, reason = decide(record, now())
        value = {"status": state, "reason": reason, "adapter": "disabled"}
    print(json.dumps(value, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
