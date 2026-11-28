import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require(process.env.RUNNER_TEMP + '/ts-old/node_modules/typescript');
const root = process.cwd();
const walk = (dir) => readdirSync(dir, {withFileTypes:true}).flatMap(e => e.isDirectory() ? walk(join(dir,e.name)) : [join(dir,e.name)]);
const oldTypes = [], newTypes = [], unresolved = [];
let checked = 0, tokenEqual = 0;
function canonical(node, sf) {
  if (ts.isStringLiteralLike(node)) return ['string',node.text];
  if (ts.isUnionTypeNode(node)) return ['union',node.types.map(n => JSON.stringify(canonical(n,sf))).sort()];
  if (ts.isTypeLiteralNode(node) && node.members.every(ts.isPropertySignature)) {
    const names = node.members.map(n => n.name.getText(sf));
    if (new Set(names).size === names.length) return ['properties',node.members.map(n => JSON.stringify(canonical(n,sf))).sort()];
  }
  const children = node.getChildren(sf);
  return children.length ? [node.kind,...children.map(n=>canonical(n,sf))] : [node.kind,node.getText(sf)];
}
for (const parent of ['apps','packages','.ia/src/systems']) {
  for (const entry of readdirSync(parent,{withFileTypes:true}).filter(x=>x.isDirectory())) {
    const pkgPath=join(root,parent,entry.name);
    let pkg;
    try {pkg=JSON.parse(readFileSync(join(pkgPath,'package.json')));} catch {continue;}
    if(pkg.private || pkg.scripts?.build !== 'tsc -p tsconfig.json')continue;
    const oldRoot=join(pkgPath,'dist'),newRoot=join(pkgPath,'.qualify-382-ts7');
    const saved=join(process.env.RUNNER_TEMP,'ts7-public',pkg.name.split('/')[1]);
    for(const file of walk(saved).filter(f=>f.endsWith('.d.ts'))) {
      const sub=relative(saved,file),newfile=join(newRoot,sub);
      mkdirSync(resolve(newfile,'..'),{recursive:true});copyFileSync(file,newfile);
      const oldfile=join(oldRoot,sub), a=readFileSync(oldfile,'utf8'),b=readFileSync(file,'utf8');
      if(a===b) continue;
      checked++;
      const oldSf=ts.createSourceFile(oldfile,a,ts.ScriptTarget.Latest,true),newSf=ts.createSourceFile(newfile,b,ts.ScriptTarget.Latest,true);
      assert.equal(oldSf.parseDiagnostics.length+newSf.parseDiagnostics.length,0);
      if(JSON.stringify(canonical(oldSf,oldSf))===JSON.stringify(canonical(newSf,newSf))) tokenEqual++;
      else unresolved.push([pkg.name,sub]);
      const spec=(file)=>'./'+relative(root,file).replace(/\.d\.ts$/,'.js');
      oldTypes.push("type Old"+checked+" = typeof import("+JSON.stringify(spec(oldfile))+");");
      newTypes.push("type New"+checked+" = typeof import("+JSON.stringify(spec(newfile))+");");
    }
  }
}
const src=['type Accept<T extends true> = T;',...oldTypes,...newTypes];
for(let i=1;i<=checked;i++)src.push("type A"+i+" = Accept<[Old"+i+"] extends [New"+i+"] ? true : false>;",
  "type B"+i+" = Accept<[New"+i+"] extends [Old"+i+"] ? true : false>;");
const fixture=join(root,'qualify-382-consumers.ts');
writeFileSync(fixture,src.join('\n'));
const opts={target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,
  strict:true,skipLibCheck:true,exactOptionalPropertyTypes:true,noUncheckedIndexedAccess:true,noEmit:true,types:['node']};
const program=ts.createProgram([fixture],opts);
const diagnostics=ts.getPreEmitDiagnostics(program);
console.log('Declaration source files checked:',checked,'canonical trees equal:',tokenEqual,'remaining:',JSON.stringify(unresolved));
for(const d of diagnostics)console.log(ts.flattenDiagnosticMessageText(d.messageText,'\n'));
assert.equal(checked,50);assert.equal(diagnostics.length,0,'two-way value export compatibility');
console.log('PASS: TypeScript 5.9.3 accepts previous and candidate value-export types in both directions for all changed declaration files.');
