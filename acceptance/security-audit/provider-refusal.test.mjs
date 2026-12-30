// UNFROZEN, NOT EXECUTED. Intended: acceptance/security-audit/provider-refusal.test.mjs
// Generic top-level protocol fixtures only. No blocked finding/reproduction/provider execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync,readdirSync,existsSync,lstatSync,rmSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {REFUSAL,events,refusalEvent,makeFixture} from './provider-refusal-fixtures.mjs';
const ROOT=process.env.PANDASTACK_CANDIDATE_ROOT||fileURLToPath(new URL('../../',import.meta.url));
const imp=p=>import(pathToFileURL(resolve(ROOT,p)));
const [{readCodexResult},{classifyOutcome},native,{reviewStatus}]=await Promise.all([
 imp('graphs/autobuild/tool/lib/codex.mjs'),imp('graphs/autobuild/tool/lib/limits.mjs'),
 imp('graphs/hunt/skills/bughunt/native-runner.mjs'),imp('graphs/hunt/skills/bughunt/review-status.mjs')]);
const sha=b=>createHash('sha256').update(b).digest('hex');
const parse=(t,rows)=>{const dir=mkdtempSync(join(tmpdir(),'refusal-protocol-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const file=join(dir,'stream.jsonl');writeFileSync(file,events(rows));return readCodexResult(file);};
const start=(f,processRunner,extra={})=>native.runNativeHunt({repo:f.repo,tree:join(f.prep.stateDir,'tree'),stateDir:f.prep.stateDir,config:f.config,mode:'discover',processRunner,...extra});
const noCalls=async()=>assert.fail('guard must prevent any provider/evidence callback');
const receiptFile=f=>join(f.common,'native-hunt-refusal.json');
const json=p=>JSON.parse(readFileSync(p,'utf8'));
const noRetryAdvice=text=>assert.doesNotMatch(text,/rephrase|rerun|retry it|remove[^\n]*lock/i);

for(const event of ['error','turn.failed'])test(`trusted ${event} protocol produces sticky nonretryable refusal`,t=>{
 const row=event==='error'?{type:event,message:REFUSAL}:refusalEvent();
 const parsed=parse(t,[row,{type:'turn.completed',usage:{}}]);
 assert.equal(parsed.is_error,true);assert.equal(parsed.subtype,'error_during_execution');
 assert.deepEqual(parsed.providerRefusal,{kind:'provider_refusal',retryable:false,event,line:1});
 assert.deepEqual(classifyOutcome({result:parsed}),{kind:'provider_refusal',retryable:false,message:'Provider declined this work; automatic retry is blocked.'});
});
test('refusal wording in tool/agent/raw text never grants protocol classification',t=>{
 const parsed=parse(t,[{type:'item.completed',item:{type:'command_execution',aggregated_output:REFUSAL}},
  {type:'item.completed',item:{type:'agent_message',text:REFUSAL}},{type:'turn.completed',usage:{}}]);
 assert.equal(parsed.is_error,false);assert.equal(parsed.providerRefusal,undefined);
 for(const args of [{result:parsed},{text:REFUSAL},{result:{subtype:'error_during_execution',is_error:true,result:REFUSAL}}])assert.equal(classifyOutcome(args).kind,'normal');
});
for(const [message,kind] of [['usage limit reached','usage_limit'],['credit balance is too low','billing'],['authentication required','auth'],['overloaded','transient'],['ordinary generic failure','normal']])test(`existing ${kind} protocol classification remains unchanged`,t=>{
 const parsed=parse(t,[{type:'turn.failed',error:{message}}]);assert.equal(parsed.providerRefusal,undefined);assert.equal(classifyOutcome({result:parsed}).kind,kind);
});

// A declined hunt step is an ordinary gap in that one hunt: recorded in its ledger, never a pass, and never sent to the same
// provider again at that commit. It freezes nothing (owner's order, 2026-12-29: "Remove that safety rule.").
const declined=ledger=>ledger.runs.at(-1).declined;
const saved=f=>json(join(f.prep.stateDir,'ledger.json'));
// Real evidence rechecks may run; every provider call goes to `answer`.
const withRecheck=(answer,evidence=[])=>async(bin,argv,opts)=>{
 if(bin===process.execPath){evidence.push(argv[1]);return native.runNativeProcess(bin,argv,opts);}
 return answer(bin,argv,opts);
};

test('a declined impact map ends the run unfinished, is recorded, and grants no PR completion',async t=>{
 const f=await makeFixture(ROOT,t),log=[];const result=await start(f,f.runner(),{log:s=>log.push(s)});
 assert.equal(result.code,12);assert.equal(f.calls.length,1);assert.equal(result.ledger.status,'escalate');
 assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).hunted,false);
 assert.deepEqual(declined(saved(f)),[f.calls[0].label]);
 assert.match(result.ledger.reason,/declined by the provider: impact map/i);noRetryAdvice(result.ledger.reason);noRetryAdvice(log.join('\n'));
 assert.equal(lstatSync(f.calls[0].runDir).mode&0o777,0o700);
 assert.equal(existsSync(receiptFile(f)),false);assert.equal(existsSync(join(f.common,'native-hunt.lock')),false);
});

test('completed impact is retained, a declined hunter is never re-sent, the other hunters each run once and the hunt is no pass',async t=>{
 const f=await makeFixture(ROOT,t),refused=f.runner({refuse:'hunter'}),clean=f.runner({refuse:'never'}),evidence=[],outputs=[];
 const answer=async(bin,argv,opts)=>{
  const first=opts.env.PANDASTACK_HUNT_ROLE==='hunter'&&!f.calls.some(c=>c.role==='hunter');
  const code=await(first?refused:clean)(bin,argv,opts);
  if(!first)for(const file of [opts.logFile,argv[argv.indexOf('--output-last-message')+1]])outputs.push([file,sha(readFileSync(file))]);
  return code;
 };
 const result=await start(f,withRecheck(answer,evidence));
 assert.equal(result.code,0);assert.equal(result.ledger.status,'done');assert.deepEqual(evidence,['recheck']);
 const [impact,refusedCall,...others]=f.calls;
 assert.equal(impact.role,'impact-mapper');assert.ok(others.length>=1);assert.ok([refusedCall,...others].every(c=>c.role==='hunter'));
 assert.equal(new Set(f.calls.map(c=>c.label)).size,f.calls.length,'every step is sent once');
 assert.deepEqual(declined(saved(f)),[refusedCall.label]);
 const lens=refusedCall.label.replace('hunt: ',''),rows=result.ledger.coverage;
 assert.deepEqual(rows.filter(r=>r.status!=='covered').map(r=>[r.lens,r.status,r.declinedBy]),[[lens,'not_covered','codex']]);
 assert.equal(rows.length,1+others.length);
 assert.equal(outputs.length,2*(1+others.length));for(const [file,hash] of outputs)assert.equal(sha(readFileSync(file)),hash,file);
 const status=reviewStatus(f.repo,'HEAD',{base:'main'});assert.equal(status.disposition,'manual_review');assert.match(status.because.join(),new RegExp(lens));
 const before=f.calls.length;await start(f,withRecheck(clean));
 const again=f.calls.slice(before).map(c=>c.label);assert.ok(again.length>=2);assert.equal(again.includes(refusedCall.label),false);
 assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).disposition,'manual_review');
});

test('a decline that arrives after an ordinary sibling failed is recorded, and no queued hunter starts',async t=>{
 const f=await makeFixture(ROOT,t);f.config.maxConcurrentSubagents=2;
 const clean=f.runner({refuse:'never'});let hunters=0,refusedLabel;
 const processRunner=async(bin,argv,opts)=>{
  if(opts.env.PANDASTACK_HUNT_ROLE!=='hunter')return clean(bin,argv,opts);
  assert.equal(bin,'inert-protocol');hunters++;
  f.calls.push({role:'hunter',label:opts.env.PANDASTACK_HUNT_LABEL,logFile:opts.logFile,runDir:dirname(opts.logFile)});
  writeFileSync(opts.logFile+'.stderr','');
  if(hunters===1){writeFileSync(opts.logFile,events([{type:'turn.failed',error:{message:'ordinary generic failure'}}]));return 1;}
  assert.equal(hunters,2,'no queued third hunter may start');refusedLabel=opts.env.PANDASTACK_HUNT_LABEL;
  await new Promise(resolve=>setImmediate(resolve));
  writeFileSync(opts.logFile,events([refusalEvent()]));return 1;
 };
 const result=await start(f,processRunner);assert.notEqual(result.code,0);assert.equal(result.ledger.status,'escalate');
 assert.equal(hunters,2);assert.deepEqual(declined(saved(f)),[refusedLabel]);
 assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).hunted,false);
 const before=f.calls.length;await start(f,withRecheck(clean));
 assert.equal(f.calls.slice(before).some(c=>c.label===refusedLabel),false);
});

test('after a declined impact map neither a direct nor an autobuild hunt sends it again at that commit; a new commit is hunted',async t=>{
 const f=await makeFixture(ROOT,t);await start(f,f.runner());
 const sentinel=join(f.prep.stateDir,'tree','retained-sentinel.txt');writeFileSync(sentinel,'keep');
 const entries=()=>readdirSync(join(f.prep.stateDir,'native')).sort(),before=entries(),messages=[],log=s=>messages.push(s);
 const direct=await start(f,noCalls,{runId:'different-run',log});assert.equal(direct.code,12);assert.equal(direct.ledger,null);
 const cli=await imp('graphs/hunt/skills/bughunt/native-cli.mjs');
 for(const mode of ['discover','fix'])assert.equal(await cli.main(['--repo',f.repo,'--base','main','--mode',mode]),12);
 const {runBughunt}=await imp('graphs/autobuild/tool/lib/bughunt.mjs');
 assert.equal(await runBughunt(f.config,{runId:'new-id',log}),12);
 assert.equal(messages.filter(m=>/already declined .*open to any other provider/.test(m)).length,2,messages.join('\n'));noRetryAdvice(messages.join('\n'));
 assert.equal(readFileSync(sentinel,'utf8'),'keep');assert.deepEqual(entries(),before);
 writeFileSync(join(f.repo,'unrelated.mjs'),'export const other = 1;\n');f.git('add','.');f.git('commit','-qm','independent ordinary change');
 const {prepareHunt}=await imp('graphs/hunt/skills/bughunt/land.mjs');f.prep=prepareHunt({repo:f.repo,target:'autobuild',base:'main',stamp:'next'});
 const calls=f.calls.length;await start(f,withRecheck(f.runner({refuse:'never'})));assert.ok(f.calls.length>calls);
 assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).disposition,'pass');
});

test('autobuild accepts another provider\'s passing hunt at the commit where a step was declined, after its own gate, and keeps that review',async t=>{
 const f=await makeFixture(ROOT,t);await start(f,f.runner());
 const {prepareHunt}=await imp('graphs/hunt/skills/bughunt/land.mjs'),{emptyLedger,saveRun,writeLedger}=await imp('core/skills/findings/findings.mjs');
 const {runBughunt}=await imp('graphs/autobuild/tool/lib/bughunt.mjs'),{statePath}=await imp('graphs/autobuild/tool/lib/config.mjs');
 f.prep=prepareHunt({repo:f.repo,target:'autobuild',base:'main',stamp:'other'});
 const file=join(f.prep.stateDir,'ledger.json'),intake=JSON.parse(readFileSync(join(f.prep.stateDir,'intake.json'),'utf8'));
 const save=status=>writeLedger(file,saveRun(emptyLedger(f.prep.key),intake,{status:'done',mode:'discover',head:intake.target.head,findings:[],coverage:intake.lenses.routed.map(lens=>({lens,status,areas:1,note:''}))},new Date().toISOString()));
 const messages=[],run=()=>runBughunt(f.config,{runId:'later',log:s=>messages.push(s)});
 save('not_covered');const gap=readFileSync(file,'utf8');
 assert.equal(await run(),12,'an uncovered lens is still no pass');assert.equal(readFileSync(file,'utf8'),gap);
 save('covered');const passing=readFileSync(file,'utf8');
 assert.equal(await run(),0,messages.join('\n'));assert.equal(readFileSync(file,'utf8'),passing);
 mkdirSync(statePath(f.config),{recursive:true});writeFileSync(statePath(f.config,'bughunt.json'),JSON.stringify({head:intake.target.head,code:12,disposition:'manual_review'}));
 assert.equal(await run(),0,'an earlier result of its own does not outrank the pass');
 save('not_covered');assert.equal(await run(),12);assert.match(messages.at(-1),/already ran at .*manual_review/);
});

test('a receipt an older version left, sound or malformed, stops no hunt and is kept',async t=>{
 const f=await makeFixture(ROOT,t);
 for(const text of ['{}','{',JSON.stringify({version:1,kind:'provider_refusal',retryable:false,target:{head:f.git('rev-parse','HEAD')}})]){
  writeFileSync(receiptFile(f),text,{mode:0o600});let called=false;
  await native.withNativeRepoLock(f.repo,async()=>{called=true;});assert.equal(called,true);
  const calls=f.calls.length,result=await start(f,withRecheck(f.runner({refuse:'never'})));
  assert.equal(result.code,0);assert.ok(f.calls.length>calls);assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).disposition,'pass');
  assert.equal(readFileSync(receiptFile(f),'utf8'),text);
 }
});

test('a report that cannot be written loses no decline: the ledger has it and no declined step is sent again',async t=>{
 const f=await makeFixture(ROOT,t);
 mkdirSync(join(f.prep.stateDir,'report.md'));
 const result=await start(f,withRecheck(f.runner({refuse:'hunter'}))).catch(error=>({error}));
 const labels=f.calls.filter(c=>c.role==='hunter').map(c=>c.label).sort();
 assert.notEqual(result.code,0);assert.ok(labels.length>=2);assert.deepEqual([...declined(saved(f))].sort(),labels);
 assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).hunted,false);
 const before=f.calls.length;await start(f,withRecheck(f.runner({refuse:'never'}))).catch(()=>{});
 assert.equal(f.calls.slice(before).some(c=>labels.includes(c.label)),false);
});

test('a decline that cannot be saved ends the run after that one call, unfinished, and holds no lock',async t=>{
 const f=await makeFixture(ROOT,t);
 const result=await start(f,f.runner({beforeRefusal:()=>mkdirSync(join(f.prep.stateDir,'ledger.json'))})).catch(error=>({error}));
 assert.notEqual(result.code,0);assert.equal(f.calls.length,1);assert.equal(reviewStatus(f.repo,'HEAD',{base:'main'}).hunted,false);
 assert.equal(existsSync(join(f.common,'native-hunt.lock')),false);
 const again=await start(f,noCalls);assert.equal(again.code,12);assert.equal(f.calls.length,1,'the step is not sent again');
});

test('a declined hunt step does not prevent a separately selected ordinary build when no hunt is entered',async t=>{
 const f=await makeFixture(ROOT,t);await start(f,f.runner());const before=readFileSync(join(f.prep.stateDir,'ledger.json'));
 const result=f.run(f.repo,[{build:'F-1'}],f.env);assert.equal(result.code,0,result.out);assert.equal(result.calls.length,1);
 assert.equal(json(join(f.repo,'features.json')).features[0].passes,true);assert.deepEqual(readFileSync(join(f.prep.stateDir,'ledger.json')),before);
});

for(const role of ['builder','review','probe'])test(`typed ${role} refusal terminates ordinary loop once without accepting or retrying`,async t=>{
 const {project,run,KIT}=await imp('graphs/autobuild/tool/test-fixtures/project.mjs');
 const root=project(['F-1'],{finalReview:role==='review',reviewEvery:99});t.after(()=>rmSync(root,{recursive:true,force:true}));
 const env={AUTOBUILD_BACKEND:'codex',AUTOBUILD_CODEX_BIN:join(KIT,'test-fixtures/fake-codex.mjs'),AUTOBUILD_CLAUDE_BIN:'/no/claude',AUTOBUILD_BUGHUNT:'0'};
 const script=role==='review'?[{build:'F-1'},{error:REFUSAL}]:role==='probe'?[{error:'usage limit reached'},{error:REFUSAL}]:[{error:REFUSAL}];
 const result=run(root,script,env);assert.equal(result.code,15,result.out);assert.equal(result.calls.length,role==='builder'?1:2);assert.match(result.loopLog,/provider_refusal|provider declined/i);
 assert.doesNotMatch(result.loopLog,/every feature passes\. Done\./);
 if(role!=='review')assert.equal(json(join(root,'features.json')).features[0].passes,false);
});
