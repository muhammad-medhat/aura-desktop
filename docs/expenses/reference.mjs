// Design probes for disposable SQLite fixtures. Not an application entry point.
import assert from 'node:assert/strict'
const positive=n=>Number.isSafeInteger(n) && n>0
const methods=['cash','card','transfer','wallet']
function date(text){
  assert.equal(typeof text,'string')
  assert(/^\d{4}-\d{2}-\d{2}$/.test(text),'INVALID_DATE')
  const d=new Date(text+'T00:00:00Z')
  assert(Number.isFinite(d.valueOf()) && d.toISOString().slice(0,10)===text,'INVALID_DATE')
}
function label(s,max){
  assert(typeof s==='string' && s===s.trim() && /[^\s\p{M}]/u.test(s) &&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s) && [...s].length<=max,'INVALID_INPUT')
}
function transaction(ctx,write,run){
  const {db,perms}=ctx
  const actor=perms.requirePermission('expenses.manage')
  const {id,role}=actor
  assert(positive(id) && ['admin','manager'].includes(role),'FORBIDDEN')
  assert(!db.isTransaction,'BUSY')
  const verify=()=>{
    assert(perms.requirePermission('expenses.manage')===actor && actor.id===id && actor.role===role &&
      db.prepare(`SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id
        WHERE u.id=? AND r.code=? AND u.is_active=1 AND u.must_change_password=0`).get(id,role),'FORBIDDEN')
  }
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN')
  try{
    verify()
    const result=run(db,id)
    if(write) verify()
    db.exec('COMMIT')
    if(!write) verify()
    return result
  }finally{
    if(db.isTransaction) db.exec('ROLLBACK')
  }
}
export function record(ctx,input){
  return transaction(ctx,true,(db,id)=>{
    assert.deepEqual(Reflect.ownKeys(input).sort(),['amountMinor','categoryId','description','expenseDate','method','reference'])
    const {categoryId,expenseDate,amountMinor,method,description,reference}=input
    assert(positive(categoryId))
    date(expenseDate)
    assert(positive(amountMinor),'INVALID_AMOUNT')
    assert(methods.includes(method),'INVALID_METHOD')
    label(description,500)
    if(reference!==null) label(reference,100)
    return db.prepare(`INSERT INTO expenses(category_id,user_id,expense_date,amount_minor,method,description,reference)
      VALUES(?,?,?,?,?,?,?) RETURNING id`).get(categoryId,id,expenseDate,amountMinor,method,description,reference).id
  })
}
export function voidExpense(ctx,id,reason){
  return transaction(ctx,true,(db,actor)=>{
    assert(positive(id))
    label(reason,500)
    const result=db.prepare(`UPDATE expenses SET voided_by=?,voided_at=CURRENT_TIMESTAMP,void_reason=?
      WHERE id=? AND voided_at IS NULL`).run(actor,reason,id)
    assert.equal(result.changes,1,'NOT_FOUND_OR_ALREADY_VOIDED')
  })
}
function filter(f){
  const conditions=['voided_at IS NULL'],args=[]
  if(f.from!==undefined) {date(f.from);conditions.push('expense_date>=?');args.push(f.from)}
  if(f.to!==undefined) {date(f.to);conditions.push('expense_date<=?');args.push(f.to)}
  assert(!f.from || !f.to || f.from<=f.to,'INVALID_DATE')
  for(const [column,v] of [['user_id',f.employeeId],['category_id',f.categoryId],['method',f.method]]){
    if(v===undefined) continue
    assert(column==='method'?methods.includes(v):positive(v))
    conditions.push(column+'=?')
    args.push(v)
  }
  return {where:conditions.join(' AND '),args}
}
export function summary(ctx,f={}){
  return transaction(ctx,false,db=>{
    const {where,args}=filter(f)
    const groups={category_id:new Map(),user_id:new Map(),method:new Map(),expense_date:new Map()}
    let total=0n,count=0
    for(const row of db.prepare('SELECT * FROM expenses WHERE '+where).iterate(...args)){
      assert(positive(row.amount_minor))
      total+=BigInt(row.amount_minor)
      assert(total<=BigInt(Number.MAX_SAFE_INTEGER),'AMOUNT_OVERFLOW')
      count++
      for(const [field,map] of Object.entries(groups)){
        const key=row[field],bucket=map.get(key)??{count:0,totalMinor:0}
        bucket.count++
        bucket.totalMinor+=row.amount_minor
        map.set(key,bucket)
      }
    }
    return {count,totalMinor:Number(total),groups}
  })
}
