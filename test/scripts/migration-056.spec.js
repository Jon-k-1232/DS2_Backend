'use strict';
// 056: tracker standard value bills 6-minute units rounded UP (045/046 truncated via integer division).
const fs=require('fs'),path=require('path'),harness=require('./helpers/pgHarness');
const {assertPlainSql}=require('../../scripts/migrate');
const file='migrations/056.tracker_standard_value_round_up.sql',sql=fs.readFileSync(file,'utf8');
const RATE=75,UNIT=RATE/10,OTHER_RATE=100;
describe('056 tracker standard value rounds 6-minute units up',function(){
 this.timeout(180000);let db,staff;const name=`ds2_mig_test_m056_${process.pid}`;
 const tracker=async(minutes,label)=>(await db('timesheet_entries').insert({account_id:1,user_id:1,notes:`056 synthetic ${label}`,category:'General Consulting',employee_name:staff.display_name,matched_user_id:3,timesheet_name:`056-${label}-${minutes}`,time_tracker_start_date:'2026-01-01',time_tracker_end_date:'2026-01-01',date:'2026-01-01',duration:minutes}).returning('*'))[0];
 const reload=row=>db('timesheet_entries').where({timesheet_entry_id:row.timesheet_entry_id}).first();
 const units=row=>Number(row.standard_value_snapshot)/UNIT;
 const funcDef=async()=>(await db.raw("SELECT pg_get_functiondef('ds2_work_cost_snapshot'::regproc) d")).rows[0].d;
 const snapshot=async()=>({audit:await db('audit_events').orderBy('event_id'),estimates:await db('legacy_work_cost_estimates').orderBy('estimate_id'),trackers:await db('timesheet_entries').orderBy('timesheet_entry_id')});
 const estimateFor=row=>db('legacy_work_cost_estimates').where({table_name:'timesheet_entries',record_id:row.timesheet_entry_id}).first();
 const psqlArgs=['-X','-1','-v','ON_ERROR_STOP=1'];
 let pre045,frozen,afterFirst,legacy5,legacy5Value,legacy7,preDef,baseline;
 before(async()=>{
  if(!harness.isAvailable())throw Error('Local sandbox required');
  // Build through 044 only, so a tracker exists when 045 freezes its estimates.
  harness.dropDb(name,{through:44});db=harness.knexFor(name);
  await db('users').where({user_id:3}).update({billing_rate:RATE});await db('users').where({user_id:2}).update({billing_rate:OTHER_RATE});
  staff=await db('users').where({user_id:3}).first();
  pre045=await tracker(5,'pre045');
  // Apply 045..055 in order, as production did.
  const dir=path.resolve('migrations');
  for(const f of fs.readdirSync(dir).filter(f=>/^\d{3}\./.test(f)&&Number(f.slice(0,3))>=45&&Number(f.slice(0,3))<=55).sort())harness.psqlFile(name,path.join(dir,f),psqlArgs);
  frozen=await estimateFor(pre045);
  // Written by the 046 function, before 056: they show the defect and are the "existing rows".
  legacy5=await tracker(5,'pre056');legacy7=await tracker(7,'pre056');
  legacy5Value=legacy5.standard_value_snapshot;
  preDef=await funcDef();baseline=await snapshot();
  // First application, the way an operator applies it by hand (psql -X -1). Every case below runs on 056.
  harness.psqlFile(name,path.resolve(file),psqlArgs);
  afterFirst=await estimateFor(pre045);
 });
 after(async()=>{if(db)await db.destroy();harness.dropDb(name);});

 it('reproduces the defect before 056: 5 minutes stored $0.00 and 7 minutes $7.50',()=>{
  expect(preDef).to.include('ceil(NEW.duration/6)');expect(preDef).not.to.include('ceil(NEW.duration/6.0)');
  // Non-null and numerically zero: a NULL must not pass as $0.00.
  expect(legacy5Value).to.be.a('string');expect(Number(legacy5Value)).to.equal(0);
  expect(legacy7.standard_value_snapshot).to.be.a('string');expect(Number(legacy7.standard_value_snapshot)).to.equal(UNIT);
 });

 it('045 froze a truncated estimate for a pre-045 tracker, and 056 leaves it unchanged',async()=>{
  expect(frozen,'045 estimate for the pre-045 tracker').to.exist;
  expect(Number(frozen.actual_duration_minutes)).to.equal(5);
  expect(Number(frozen.billing_rate_snapshot)).to.equal(RATE);
  expect(frozen.standard_value_snapshot).to.be.a('string');expect(Number(frozen.standard_value_snapshot)).to.equal(0);
  expect(afterFirst).to.deep.equal(frozen);
 });

 it('is plain SQL, idempotent, and changes no stored row, estimate or audit event',async()=>{
  expect(()=>assertPlainSql(sql,file)).not.to.throw();
  expect(sql).not.to.match(/DISABLE\s+TRIGGER|session_replication_role/i);
  // Second application (the first ran in before()); neither may touch data.
  await db.transaction(trx=>trx.raw(sql));
  expect(await snapshot()).to.deep.equal(baseline);
  expect(baseline.estimates.map(e=>e.estimate_id)).to.include(frozen.estimate_id);
  expect(await estimateFor(pre045)).to.deep.equal(frozen);
  const def=await funcDef();
  expect(def).to.include('ceil(NEW.duration/6.0)');expect(def).not.to.include('ceil(NEW.duration/6)');
 });

 for(const [minutes,expected] of [[5,1],[6,1],[7,2],[12,2]]){
  it(`a ${minutes}-minute row gives ${expected} unit(s) ($${(expected*UNIT).toFixed(2)} at $${RATE}/h)`,async()=>{
   const row=await tracker(minutes,'new');
   expect(Number(row.billing_rate_snapshot)).to.equal(RATE);
   expect(units(row)).to.equal(expected);
   expect(Number(row.standard_value_snapshot)).to.equal(expected*UNIT);
  });
 }

 it('a reviewer duration correction recomputes with the rounded-up rule and keeps the captured rate',async()=>{
  const row=await tracker(12,'corrected');
  await db('users').where({user_id:3}).update({billing_rate:999});
  try{
   await db('timesheet_entries').where({timesheet_entry_id:row.timesheet_entry_id}).update({duration:13});
   const saved=await reload(row);
   expect(Number(saved.billing_rate_snapshot)).to.equal(RATE);expect(units(saved)).to.equal(3);
  }finally{await db('users').where({user_id:3}).update({billing_rate:RATE});}
 });

 it('a note edit keeps a pre-056 row\'s historical value and ignores a supplied value',async()=>{
  expect((await reload(legacy5)).standard_value_snapshot).to.equal(legacy5Value);
  const before=await db('audit_events').where({entity:'timesheet_entries',entity_id:String(legacy5.timesheet_entry_id)}).count('* as n').first();
  await db('timesheet_entries').where({timesheet_entry_id:legacy5.timesheet_entry_id}).update({notes:'056 synthetic pre056 edited',standard_value_snapshot:123});
  const saved=await reload(legacy5);
  expect(saved.notes).to.equal('056 synthetic pre056 edited');
  // Raw comparison with the non-null pre-056 baseline: NULL or 123 both fail.
  expect(saved.standard_value_snapshot).to.equal(legacy5Value);
  expect(Number(saved.billing_rate_snapshot)).to.equal(RATE);
  const after=await db('audit_events').where({entity:'timesheet_entries',entity_id:String(legacy5.timesheet_entry_id)}).count('* as n').first();
  expect(Number(after.n)).to.equal(Number(before.n)+1);
  expect((await db.raw('SELECT ds2_verify_audit(1) v')).rows[0].v.valid).to.equal(true);
 });

 it('a duration correction on a pre-056 row applies the rounded-up rule at its captured rate',async()=>{
  expect(Number((await reload(legacy7)).standard_value_snapshot)).to.equal(UNIT);
  await db('timesheet_entries').where({timesheet_entry_id:legacy7.timesheet_entry_id}).update({duration:8});
  const saved=await reload(legacy7);
  expect(Number(saved.billing_rate_snapshot)).to.equal(RATE);
  expect(units(saved)).to.equal(2);expect(Number(saved.standard_value_snapshot)).to.equal(2*UNIT);
 });

 it('a reasoned owner correction recaptures the rate and recomputes the value',async()=>{
  const row=await tracker(5,'owner');
  await db.transaction(async trx=>{await trx.raw("SELECT set_config('app.cost_change_reason','Correct tracker owner',true)");await trx('timesheet_entries').where({timesheet_entry_id:row.timesheet_entry_id}).update({matched_user_id:2});});
  const saved=await reload(row);
  expect(Number(saved.billing_rate_snapshot)).to.equal(OTHER_RATE);
  expect(Number(saved.standard_value_snapshot)).to.equal(OTHER_RATE/10);
 });

 it('keeps the legacy estimate sidecar append-only (no supported correction path)',async()=>{
  const triggers=(await db.raw("SELECT tgname FROM pg_trigger WHERE tgrelid='legacy_work_cost_estimates'::regclass AND NOT tgisinternal AND tgenabled<>'D'")).rows.map(r=>r.tgname);
  expect(triggers).to.include.members(['ds2_audit_capture','ds2_audit_immutable','ds2_audit_no_truncate']);
  const wc=(await db.raw("SELECT tgname FROM pg_trigger WHERE tgrelid='timesheet_entries'::regclass AND tgname='ds2_work_cost_snapshot' AND tgenabled<>'D'")).rows;
  expect(wc).to.have.length(1);
 });
});
