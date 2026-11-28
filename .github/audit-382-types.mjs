import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require(process.env.RUNNER_TEMP + '/ts-old/node_modules/typescript');
const root = process.cwd();
const walk = (dir) => readdirSync(dir, {withFileTypes:true}).flatMap(e => e.isDirectory() ? walk(join(dir,e.name)) : [join(dir,e.name)]);
const oldTypes = [], newTypes = [], unresolved = [], copies = [], changed = [];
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
      const oldfile=join(oldRoot,sub); copies.push([oldfile,newfile]);
      const a=readFileSync(oldfile,'utf8'),b=readFileSync(file,'utf8');
      if(a===b) continue;
      checked++; changed[checked] = {name:pkg.name,sub,newfile};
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
function diagnostics() {
  const program = ts.createProgram([fixture], opts);
  return ts.getPreEmitDiagnostics(program).map(d=>{
    const line=d.file.getLineAndCharacterOfPosition(d.start).line;
    const text=d.file.text.split('\n')[line];
    const name=text.match(/^type ([AB])(\d+)/);
    assert.equal(d.file.fileName,fixture);
    assert.ok(name,text);
    return name[1]+name[2]+" "+changed[Number(name[2])].name+"/"+changed[Number(name[2])].sub+
      ": "+ts.flattenDiagnosticMessageText(d.messageText,'\n');
  }).sort();
}
console.log('Declaration source files checked:',checked,'canonical trees equal:',tokenEqual,'remaining:',JSON.stringify(unresolved));
assert.equal(checked,50); assert.equal(tokenEqual,49);
assert.deepEqual(unresolved,[['@inventarch/workspace-runtime','authoring-format.d.ts']]);
const candidate=diagnostics();
for(const [oldfile,newfile] of copies) copyFileSync(oldfile,newfile);
const identityControl=diagnostics();
console.log('Two-copy control using original 3.11.0 declarations:',JSON.stringify(identityControl));
console.log('TypeScript 7 comparison:',JSON.stringify(candidate));
assert.deepEqual(candidate,identityControl,'candidate adds a failure over the original-vs-identical-copy control');
assert.ok(candidate.every(s=>!s.includes('authoring-format.d.ts')),'the single nonidentical declaration must pass in both directions');
const residue=changed.find(c=>c?.sub==='authoring-format.d.ts' && c?.name==='@inventarch/workspace-runtime');
const original=readFileSync(residue.newfile,'utf8'),sig='export declare const authoringDigest: (value: unknown) => string;';
assert.ok(original.includes(sig));
writeFileSync(residue.newfile,original.replace(sig,'export declare const authoringDigest: (value: number) => number;'));
const negative=diagnostics();
assert.ok(negative.some(e=>e.includes('authoring-format.d.ts')),'control must detect a real changed function signature');
console.log('PASS: 49 normalized declaration trees equal. The remaining authoringDigest type assigns both ways; a changed argument and return type fails. No new cross-copy assignment failures.');
