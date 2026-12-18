import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
const files=['static/app.js','static/styles.css','static/materials.js'];
const frontend=await Promise.all(files.map(async file=>({file,modified_at:(await fs.stat(file)).mtime.toISOString(),sha256:createHash('sha256').update(await fs.readFile(file)).digest('hex')})));
const newest=Math.max(...frontend.map(f=>Date.parse(f.modified_at)));
const specs=[['ledger_type_problem_company','test-artifacts/ledger-type-problem/fixture.json'],['resource_entry_name','test-artifacts/resource-entry-name/fixture.json'],['workflow_stages','test-artifacts/workflow-stages/fixture.json'],['station_materials','test-artifacts/station-materials/fixture.json'],['browser_check','test-artifacts/browser-validation.json'],['ledger_node_filters','test-artifacts/ledger-node-filters/fixture.json'],['multiselect','test-artifacts/multiselect-validation.json'],['problem_columns','test-artifacts/problem-columns/fixture.json']];
const results=[];
for(const [script,file]of specs){
 const r=JSON.parse(await fs.readFile(file,'utf8')),verified=r.verified_at||r.finished_at,fresh=Date.parse(verified)>newest;
 if(r.status!=='passed'||!fresh||!Array.isArray(r.checks)||!r.checks.length)throw Error('Failed, incomplete or stale '+file);
 const errors=r.errors||r.uncaught_exceptions||[];
 if(errors.length||r.external_requests?.length||r.interception_errors?.length||r.blocked_writes?.length)throw Error('Browser/interception errors or prohibited requests '+file);
 if(script==='ledger_type_problem_company'&&(r.business_writes.length||r.bootstrap_before_sha256!==r.bootstrap_after_sha256||r.combinations.length!==2916||r.record_count!==192))throw Error('Classification scope/zero-write/hash coverage failed');
 results.push({script,file,status:r.status,verified_at:verified,checks:r.checks.length,combinations:r.combinations?.length,record_count:r.record_count,external_requests:r.external_requests?.length||0,errors:errors.length,fresh_after_frontend:true,created_fixture_ids:r.created_fixture_ids||[]});
}
const report={status:'passed',verified_at:new Date().toISOString(),url:'http://127.0.0.1:8767',frontend,total_checks:results.reduce((s,r)=>s+r.checks,0),results,production_executed:false};
await fs.writeFile('test-artifacts/resource-entry-name/browser-regressions.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
