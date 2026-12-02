import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const destination=resolve(process.argv[2]||'.release');
if(destination===process.cwd()||destination==='/')throw new Error('Choose a separate release directory');
await mkdir(destination,{recursive:true});
await rm(join(destination,'build'),{recursive:true,force:true});
await cp('build',join(destination,'build'),{recursive:true});
const runtime=await Bun.build({entrypoints:['node_modules/@sveltejs/kit/src/exports/node/index.js'],target:'bun',minify:false});
if(!runtime.success)throw new Error(runtime.logs.join('\n'));
await writeFile(join(destination,'build/server/chunks/kit-node-runtime.js'),await runtime.outputs[0].text());
for(const name of await readdir(join(destination,'build/server/chunks'))){
 if(!name.endsWith('.js'))continue;
 const path=join(destination,'build/server/chunks',name);const contents=await readFile(path,'utf8');
 if(contents.includes('"@sveltejs/kit/node"'))await writeFile(path,contents.replaceAll('"@sveltejs/kit/node"','"./kit-node-runtime.js"'));
}
const runner=await Bun.build({entrypoints:['run-batch.ts'],target:'bun',minify:false});
if(!runner.success)throw new Error(runner.logs.join('\n'));
await writeFile(join(destination,'run-batch.ts'),await runner.outputs[0].text());
await cp('src',join(destination,'src'),{recursive:true});
await cp('run-batch.ts',join(destination,'run-batch.source.ts'));
await cp('README.md',join(destination,'README.md'));
await writeFile(join(destination,'package.json'),JSON.stringify({name:'torplex-release',type:'module',private:true}));
await writeFile(join(destination,'release.json'),JSON.stringify({builtAt:new Date().toISOString(),model:'gpt-6.1-sol',reasoning:'high',bundled:true},null,2));
// Build output can inherit a private developer umask. The deployed service is
// a different user; this artifact contains application code, never credentials.
async function readable(directory:string){
 await chmod(directory,0o755);
 for(const entry of await readdir(directory,{withFileTypes:true})){
  const path=join(directory,entry.name);
  if(entry.isDirectory())await readable(path);else if(entry.isFile())await chmod(path,0o644);
 }
}
await readable(destination);
console.log(`Release packaged at ${destination}`);
