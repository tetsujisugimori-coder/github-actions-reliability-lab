"""Write an instrumented view into a separate, clean Math-Art-Lab worktree."""
from pathlib import Path
from subprocess import check_output
from sys import argv

root = Path(argv[1]).resolve()
source = root / "src/cooperation-view.ts"
allowed = {
    "448c8356e6c94b801cf907cabda4dd296cbffe0c",
    "2cd2d95b72fdf7e260210d9ab7ba7a2b2af893dc",
}
assert check_output(["git", "-C", root, "rev-parse", "HEAD"], text=True).strip() in allowed
assert not check_output(["git", "-C", root, "status", "--porcelain", "--untracked-files=no"])
text = source.read_text(encoding="utf-8")
changes = {
    "  function pause(){playing=false;if(timer!==null)clearTimeout(timer);timer=null;}": """  function diagnostic(event:string,extra:Record<string,unknown>={}){
    const hook=(window as Window & {__latticeStudy?: (entry:Record<string,unknown>)=>void}).__latticeStudy;
    hook?.({event,time:performance.now(),playing,generation:left.generation,...extra});
  }
  function pause(){
    playing=false;diagnostic('playing.changed');
    if(timer!==null){clearTimeout(timer);diagnostic('timer.cleared',{timer});}
    timer=null;
  }""",
    "    main.dataset.generation=String(left.generation);main.dataset.playing=String(playing);": """    diagnostic('draw.start');
    main.dataset.generation=String(left.generation);main.dataset.playing=String(playing);""",
    """  function schedule(){if(!playing||disposed||timer!==null)return;timer=setTimeout(()=>{timer=null;if(!playing||disposed)return;left=advance(left);if(right)right=advance(right);refresh();schedule();},1000/speed);}""": """  function schedule(){
    if(!playing||disposed||timer!==null)return;
    const handle=setTimeout(()=>{
      diagnostic('timer.fired',{timer:handle});
      timer=null;
      diagnostic('timer.guard',{allowed:playing&&!disposed});
      if(!playing||disposed)return;
      const prior=left.generation;
      left=advance(left);if(right)right=advance(right);
      diagnostic('generation.changed',{previous:prior,current:left.generation});
      refresh();schedule();
    },1000/speed);
    timer=handle;diagnostic('timer.reserved',{timer:handle});
  }""",
}
for prior, replacement in changes.items():
    if text.count(prior) != 1:
        raise SystemExit("Source context does not match the fixed version")
    text = text.replace(prior, replacement, 1)
source.write_text(text, encoding="utf-8")
