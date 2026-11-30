import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TicketDatabase } from '../src/db.js';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'finote-draw-'));
  const db=new TicketDatabase(path.join(dir,'db.sqlite'));
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  db.addAdmin(123);
  db.setSetting('sales_open','false',123);
  return db;
}
test('all 200 numbers participate even with no digital tickets; redraw is distinct and audited',t=>{
  const db=fixture(t);
  assert.throws(()=>db.drawWinners(999),/Admin/);
  const result=db.drawWinners(123);
  assert.equal(result.winners.length,3);
  for(const w of result.winners){
    assert.ok(w.ticket_number>=1 && w.ticket_number<=200);
    assert.equal(w.candidate_count,200);
    assert.equal(w.winner_name,'');
  }
  assert.equal(db.getWinners().length,0);
  const old=result.winners.find(w=>w.pool===200);
  const next=db.redrawNumber(123,200,old.ticket_number);
  assert.notEqual(next.ticket_number,old.ticket_number);
  assert.equal(next.candidate_count,199);
  assert.throws(()=>db.redrawNumber(123,200,old.ticket_number),/outdated/);
  assert.throws(()=>db.redrawNumber(999,200),/Admin/);
  assert.throws(()=>db.setSetting('sales_open','true',123),/cannot reopen/);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM draw_number_attempts').get().c,4);
  const published=db.publishWinners(123);
  assert.equal(published.length,3);
  assert.equal(published.find(w=>w.pool===200).ticket_number,next.ticket_number);
  assert.throws(()=>db.redrawNumber(123,200),/Published/);
  assert.throws(()=>db.publishWinners(123),/already published/);
  assert.equal(db.getWinners().length,3);
  db.forceClearOperationalData(123);
  assert.equal(db.getWinners({publishedOnly:false}).length,0);
});
test('registered holder is resolved and cannot be redrawn; publication links the actual ticket',t=>{
  const db=fixture(t);
  const w=db.drawWinners(123).winners.find(x=>x.pool===100);
  db.ensureUser(456);
  const now=new Date().toISOString();
  db.db.prepare(`INSERT INTO purchases(id,buyer_telegram_id,buyer_name,buyer_phone,package_type,amount_etb,source,status,reserved_until,created_at,paid_at) VALUES(?,?,?,?,?,?,'direct','paid',?,?,?)`).run('p1',456,'Test Buyer','0912345678','100',100,now,now,now);
  db.db.prepare(`INSERT INTO tickets(id,purchase_id,pool,number,owner_telegram_id,owner_name,owner_phone,issued_at) VALUES(?,?,?,?,?,?,?,?)`).run('t1','p1',100,w.ticket_number,456,'Test Buyer','0912345678',now);
  assert.equal(db.getWinners({publishedOnly:false}).find(x=>x.pool===100).winner_name,'Test Buyer');
  assert.throws(()=>db.redrawNumber(123,100),/registered ticket holder/);
  assert.equal(db.winnerForPurchase('p1'),null);
  db.publishWinners(123);
  assert.equal(db.winnerForPurchase('p1').ticket_number,w.ticket_number);
  assert.equal(db.getWinners().find(x=>x.pool===100).winner_name,'Test Buyer');
});
