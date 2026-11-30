import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as report from '../src/lib/foremanDailyReport.ts';
import { isPmcdecorEmail } from '../src/lib/timecardNotification.ts';
import { isRouteAuthorizedApiRequest } from '../src/lib/permissionRoutes.js';
import { authorizedMarketSync } from '../src/lib/marketSyncAuth.ts';
import { config } from '../netlify/functions/foreman-daily-reports.mts';

const person = { id: 'employee-1', firstName: 'Lee', email: 'lee@pmcdecor.com' };
function fixture() {
  return {
    foremen: [person], projects: ['101','102','103','104'].map(id => ({ id, name: 'Job '+id, number: id })),
    assignments: [{ projectId: '101', employeeId: person.id }],
    lines: [
      { projectId: '101', creator: 'Coworker', login: 'other@example.com', item: 'Concrete <A>', used: 0, delivered: 2, unit: 'ea', notes: 'Level 1', status: 'approved' },
      { projectId: '102', creator: 'Lee', login: 'LEE@pmcdecor.com', item: 'Formwork', used: 3, delivered: null, unit: 'hours' },
      { projectId: '104', creator: 'Other', login: 'elsewhere@example.com', item: 'Unrelated job' },
    ],
    cards: [
      { projectId: '103', login: person.email, workerId: '10', partyName: 'Joe Worker', party: 'Joe Worker', hours: 4 },
      { projectId: '103', login: 'other@example.com', partyName: 'Joe Worker', party: 'Joe Worker', hours: 0.5 },
      { projectId: '103', login: 'other@example.com', partyName: 'Sub Contractor', party: 'Sub Contractor', hours: 7 },
    ],
  };
}

test('05:45 Eastern uses the previous calendar date through DST and year boundaries', () => {
  assert.equal(config.schedule, '45,50,55 9,10 * * *');
  for (const [instant, expected] of [
    ['2026-12-01T10:44:59Z', null], ['2026-12-01T10:45:00Z','2026-11-30'],
    ['2026-03-08T09:45:00Z','2026-03-07'], ['2026-03-08T10:45:00Z',null],
    ['2026-11-01T09:45:00Z',null], ['2026-11-01T10:50:00Z','2026-10-31'],
    ['2027-01-01T10:55:15Z','2026-12-31'],
  ]) assert.equal(report.dueForemanWorkDate(new Date(instant)),expected);
});

test('a recipient sees all project submitters, actual units and unique timecard workers for their jobs', () => {
  const day = fixture();
  const mail = report.buildForemanEmail('123','2026-11-25',person,day);
  assert.match(mail.text,/Job 101[\s\S]*Coworker/);
  assert.match(mail.text,/Used 0 ea \| Delivered 2 ea/);
  assert.match(mail.html,/Concrete &lt;A&gt;/);
  assert.match(mail.text,/Job 102[\s\S]*Used 3 hours/);
  assert.match(mail.text,/Job 103[\s\S]*Joe Worker · 4.5 hr\nProject timecard total · 4.5 hr/);
  assert.match(mail.html,/Joe Worker<\/td><td[^>]*>4\.5 hr<\/td>/);
  assert.equal(mail.text.split('Joe Worker').length,2);
  assert.doesNotMatch(mail.text,/Sub Contractor|Job 104|Unrelated job/);
  assert.match(mail.html,/projects\/101\/tools\/dailylog\/list\?date=2026-11-25/);
  day.assignments=[]; day.lines=[]; day.cards=[];
  assert.match(report.buildForemanEmail('123','2026-11-25',person,day).text,/no saved project assignments or entries/);
});

test('timecard totals include all recorded hours and distinguish missing hours, zero, and employees with the same name', () => {
  const day = fixture();
  day.cards = [
    { projectId:'101', workerId:'1', partyName:'Riley', hours:0 },
    { projectId:'101', workerId:'2', partyName:'Riley', hours:6.25 },
    { projectId:'101', workerId:'2', partyName:'Riley', hours:null },
    { projectId:'101', workerId:'3', partyName:'Jo & Lee', hours:null },
    { projectId:'101', partyName:null, hours:0.5 },
    { projectId:'102', workerId:'1', partyName:'Riley', hours:1 },
    { projectId:'104', workerId:'1', partyName:'Riley', hours:12 },
  ];
  const mail = report.buildForemanEmail('123','2026-11-25',person,day);
  assert.match(mail.text,/Riley · 0 hr\n/);
  assert.match(mail.text,/Riley · 6.25 hr recorded · 1 entry missing hours/);
  assert.match(mail.text,/Employee name not recorded · 0.5 hr/);
  assert.match(mail.text,/Jo & Lee · Hours not recorded/);
  assert.match(mail.html,/Jo &amp; Lee/);
  assert.match(mail.text,/Project timecard total · 6.75 hr recorded · 2 entries missing hours/);
  assert.match(mail.text,/Job 102[\s\S]*Project timecard total · 1 hr/);
  assert.doesNotMatch(mail.text,/Job 104|12 hr/);
});

test('legacy cards join a unique worker ID by login but retain distinct workers with conflicting logins', () => {
  const day = fixture();
  day.cards = [
    { projectId:'101', workerId:'1', workerLogin:'a@example.com', partyName:'Lee', hours:4 },
    { projectId:'101', workerLogin:'A@example.com', partyName:'Lee', hours:1 },
    { projectId:'101', workerLogin:'b@example.com', partyName:'Lee', hours:0.5 },
  ];
  const mail = report.buildForemanEmail('123','2026-11-25',person,day);
  assert.match(mail.text,/Lee · 5 hr\nLee · 0.5 hr\nProject timecard total · 5.5 hr/);
});

function loadWithMocks(file, imports, globals = {}) {
  const js = ts.transpileModule(fs.readFileSync(file,'utf8'), {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText;
  const module = { exports: {} };
  vm.runInNewContext(js, { module, exports: module.exports, require: id => { assert.ok(id in imports,id); return imports[id]; },
    process: {env: {RESEND_API_KEY:'fixture', PROCORE_COMPANY_ID:'123'}}, Response, console: {error(){}}, setTimeout: fn => fn(), ...globals });
  return module.exports;
}

test('only the exact secret-authenticated POST can run the dated job', async () => {
  const path='/api/cron/foreman-daily-reports';
  assert.equal(isRouteAuthorizedApiRequest(path,'POST'),true);
  assert.equal(isRouteAuthorizedApiRequest(path,'GET'),false);
  assert.equal(isRouteAuthorizedApiRequest(path+'/other','POST'),false);
  let due=null; const calls=[];
  const route=loadWithMocks('src/app'+path+'/route.ts',{
    '@/lib/marketSyncAuth':{authorizedMarketSync: value=>authorizedMarketSync(value,'fixture')},
    '@/lib/foremanDailyReport':{dueForemanWorkDate:()=>due},
    '@/lib/sendForemanDailyReports':{sendForemanDailyReports:async (...args)=>{calls.push(args);return {failed:0};}},
  });
  const req=secret=>new Request('https://example.test'+path+'?companyId=999&date=2020-01-01',{method:'POST',headers:{'x-sync-secret':secret}});
  assert.equal((await route.POST(req('wrong'))).status,401);
  assert.equal((await (await route.POST(req('fixture'))).json()).skipped,true);
  assert.equal(calls.length,0);
  due='2026-11-25';
  assert.equal((await route.POST(req('fixture'))).status,200);
  assert.deepEqual(calls,[['123',due]]);
});

test('a lost receipt replays the frozen email and blind copy, then subsequent ticks skip it', async () => {
  const day=fixture(), sends=[];
  let frozen, sent=false, failUpdate=true;
  const db={
    $transaction:run=>run({
      $executeRaw:async (_sql,...values)=>{ frozen??=JSON.parse(values[3]); },
      $queryRaw:async ()=>[{envelope:frozen,sent_at:sent?new Date():null}],
    }),
    $queryRaw:async ()=>sent?[{id:person.id}]:[],
    $executeRaw:async ()=>{ if(failUpdate){failUpdate=false;throw Error('lost receipt');}sent=true;frozen=null; },
  };
  class Mail { emails={send:async (message,options)=>{sends.push({message,options});return {data:{id:'receipt'}};}}; }
  const {sendForemanDailyReports}=loadWithMocks('src/lib/sendForemanDailyReports.ts',{
    resend:{Resend:Mail},'./prisma':{prisma:db},'./foremanDailyReport':report,
    './loadForemanDailyReport':{loadForemanDay:async ()=>day},'./timecardNotification':{isPmcdecorEmail},
  });
  const run=()=>sendForemanDailyReports('123','2026-11-25');
  assert.equal((await run()).failed,1);
  day.lines[0].notes='new value after the first delivery';
  assert.equal((await run()).sent,1);
  assert.equal((await run()).alreadySent,1);
  assert.equal(sends.length,2);
  assert.deepEqual(sends[0],sends[1]);
  assert.deepEqual(sends[0].message.to,[person.email]);
  assert.deepEqual(sends[0].message.bcc,['todd@pmcdecor.com']);
  assert.doesNotMatch(sends[0].message.text,/new value/);
});
