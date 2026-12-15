const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../design/ui-kit.js'),'utf8')
  .replace(/^import .*?;$/gm,'').replace(/^export /gm,'');
module.exports = vm.runInNewContext(source + '\n({STYLES,workspaceStyle,sidebarSurface})', {shared:()=>null});
