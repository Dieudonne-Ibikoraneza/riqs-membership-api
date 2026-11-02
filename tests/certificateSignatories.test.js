const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register');
let rows, files, audits, fail;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGJ0AAAAASUVORK5CYII=', 'base64');
const deferred = execute => ({ execute });
const prisma = {
  certificateSignatory: {
    findMany: async () => rows,
    update: ({where, data}) => deferred(() => Object.assign(rows.find(r=>r.role===where.role), data)),
  },
  auditLog: { create: ({data}) => deferred(()=>audits.push(data)) },
  $transaction: async ops => { if (fail) throw new Error('Database unavailable'); return ops.map(op=>op.execute()); },
};
const storage = {storage:{from(){return {
  upload: async (key, bytes) => {files.set(key,bytes);return {error:null,data:{path:key}};},
  download: async key => files.has(key) ? {error:null,data:{arrayBuffer:async()=>Uint8Array.from(files.get(key)).buffer}} : {error:new Error('Missing'),data:null},
  remove: async keys => {keys.forEach(key=>files.delete(key));return {error:null,data:null};},
};}}};
for(const [file,exports] of [['../src/config/db',{prisma}],['../src/config/storage',{objectStorage:storage,DEFAULT_BUCKET:'private'}]]){const id=require.resolve(file);require.cache[id]={id,filename:id,loaded:true,exports};}
const {getCertificateSignatories,updateCertificateSignatory}=require('../src/controllers/certificateSignatoryController');
const res=()=>({code:200,setHeader(){},status(code){this.code=code;return this;},json(body){this.body=body;return this;}});
function reset(){rows=['registrar','chairman'].map(role=>({role,name:role,signaturePath:null,updatedAt:new Date()}));files=new Map();audits=[];fail=false;}
function req(extra={}){return {user:{role:'Admin',email:'admin@example.com'},params:{role:'chairman'},body:{name:'New Chairman'},...extra};}
test('admin names and private image signatures persist and become embedded certificate assets',async()=>{
 reset();let response=res();await updateCertificateSignatory(req({file:{buffer:png,size:png.length}}),response);
 assert.equal(response.code,200);assert.equal(files.size,1);assert.equal(audits.length,1);
 response=res();await getCertificateSignatories({},response);
 const chairman=response.body.signatories.find(r=>r.role==='chairman');
 assert.equal(chairman.name,'New Chairman');assert.equal(chairman.signature,'data:image/png;base64,'+png.toString('base64'));
 assert.equal(response.body.signatories.find(r=>r.role==='registrar').name,'registrar');
 await updateCertificateSignatory(req({body:{name:'Changed name'}}),res());assert.equal(files.size,1);assert.ok(rows[1].signaturePath);
 await updateCertificateSignatory(req({body:{name:'Changed name',removeSignature:'true'}}),res());assert.equal(rows[1].signaturePath,null);
});
test('unauthorized edits and non-image files are rejected before storage or database changes',async()=>{
 for(const request of [req({user:{role:'Admin_Assistant'}}),req({params:{role:'other'}}),req({body:{name:' '}}),req({file:{buffer:Buffer.from('%PDF-1.4'),size:8}}),req({file:{buffer:png,size:3*1024*1024}})]){
  reset();const response=res();await updateCertificateSignatory(request,response);assert.ok([400,403].includes(response.code));assert.equal(files.size,0);assert.equal(audits.length,0);
 }
});
test('failed database save cleans up the new file and leaves current signatories intact',async()=>{
 reset();fail=true;const response=res();await updateCertificateSignatory(req({file:{buffer:png,size:png.length}}),response);
 assert.equal(response.code,500);assert.equal(files.size,0);assert.equal(rows[1].name,'chairman');assert.equal(rows[1].signaturePath,null);
});
test('missing configured signature prevents exporting certificates with incomplete signatories',async()=>{
 reset();rows[0].signaturePath='missing.png';const response=res();await getCertificateSignatories({},response);assert.equal(response.code,503);
});
