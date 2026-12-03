'use strict';
const fs = require('node:fs');
const fd = fs.openSync(process.argv[2], 'wx', 0o600);
fs.writeSync(fd, JSON.stringify({ready: true}) + '\n');
fs.fdatasyncSync(fd);
process.stdout.write('READY\n');
setInterval(() => {}, 1000);
