// Executable design model for trusted test fixtures only. No application imports this module.
function check(condition,code='FAILED'){
  if(!condition) throw Error(code)
}
function integer(n,min=0){
  check(Number.isSafeInteger(n) && n>=min,'AMOUNT_OVERFLOW')
  return n
}
export function amount(row,qty){
  const sold=integer(row.quantity_scaled,1)
  const prior=integer(row.returned)
  check(Number.isSafeInteger(qty) && qty>0 && qty<=sold-prior,'INVALID_QUANTITY')
  const end=prior+qty
  const q=BigInt(sold)
  // Match migration 006, including its guard on the gross numerator.
  check(BigInt(integer(row.gross_minor))*BigInt(end)+q/2n<=9223372036854775807n,'AMOUNT_OVERFLOW')
  const rounded=(a,n)=>Number((BigInt(integer(a))*BigInt(n)+q/2n)/q)
  const delta=(value,used)=>{
    check(rounded(value,prior)===used)
    return integer(rounded(value,end)-used)
  }
  const discount=delta(row.discount_minor,row.usedDiscount)
  const net=delta(row.total_minor,row.usedNet)
  return {gross:integer(discount+net),discount,net}
}

export function revision(db,id){
  return db.prepare(`SELECT coalesce(max(id),0) lastItemId,
    (SELECT coalesce(max(id),0) FROM payments WHERE sale_id=?) lastPaymentId
    FROM sale_items WHERE sale_id=?`).get(id,id)
}

// Test-only transaction sketch. The fixture supplies a trusted permission service.
export function simulate(db,permissions,request){
  const {saleId,selection,expected,refunds=[]}=request
  const actor=permissions.requirePermission('sales.return')
  check(!db.isTransaction,'BUSY')
  db.exec('BEGIN IMMEDIATE')
  try {
    const header=db.prepare('SELECT user_id FROM sales WHERE id=?').get(saleId)
    check(header,'NOT_FOUND')
    const authorize=()=>check(permissions.requirePermission('sales.return')===actor &&
      permissions.requireInvoice(header.user_id)===actor,'FORBIDDEN')
    authorize()
    const current=revision(db,saleId)
    check(current.lastItemId===expected.lastItemId && current.lastPaymentId===expected.lastPaymentId,'STALE_INVOICE')
    const balance=()=>db.prepare('SELECT balance_minor FROM sale_balances WHERE sale_id=?').get(saleId).balance_minor
    const before=balance()
    const originals=db.prepare(`SELECT o.*,coalesce(sum(r.quantity_scaled),0) returned,
      coalesce(sum(r.discount_minor),0) usedDiscount,coalesce(sum(r.total_minor),0) usedNet
      FROM sale_items o LEFT JOIN sale_items r ON r.original_item_id=o.id
      WHERE o.sale_id=? AND o.original_item_id IS NULL GROUP BY o.id ORDER BY o.id`).all(saleId)
    check(originals.length,'NOT_RETURNABLE')
    const available=new Map(originals.map(o=>[o.id,o]))
    let lines=[]
    if(selection){
      check(selection.mode==='full'||selection.mode==='partial','INVALID_INPUT')
      lines=selection.mode==='full'?originals.filter(o=>o.returned<o.quantity_scaled)
        .map(o=>({originalItemId:o.id,quantityScaled:o.quantity_scaled-o.returned})):selection.lines
      check(lines.length>0 && lines.length<=100,'NOT_RETURNABLE')
      check(request.reason?.trim(),'INVALID_INPUT')
    } else check(refunds.length,'INVALID_REFUND')
    let returned=0
    for(const {originalItemId,quantityScaled} of lines){
      const o=available.get(originalItemId)
      check(o,'NOT_RETURNABLE')
      available.delete(originalItemId)
      const part=amount(o,quantityScaled)
      returned=integer(returned+part.net)
      const movement=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,
        quantity_change_scaled,notes) VALUES(?,?,'customer_return',?,?)`)
        .run(o.variant_id,actor.id,quantityScaled,request.reason.trim()).lastInsertRowid
      db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,
        unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(saleId,o.variant_id,movement,o.id,o.sku,o.item_name,
          o.unit_code,quantityScaled,o.unit_price_minor,o.unit_cost_minor,part.gross,part.discount)
    }
    const due=Math.max(0,returned-before)
    check(request.expectedRefundableMinor===due && (!selection || request.expectedReturnMinor===returned),'STALE_INVOICE')
    let refunded=0
    check(refunds.length<=10,'INVALID_REFUND')
    for(const p of refunds){
      check(['cash','card','transfer','wallet'].includes(p.method) && Number.isSafeInteger(p.amountMinor)
        && p.amountMinor>0 && p.amountMinor<=due-refunded,'INVALID_REFUND')
      db.prepare(`INSERT INTO payments(sale_id,user_id,direction,method,amount_minor,reference)
        VALUES(?,?,'refund',?,?,?)`).run(saleId,actor.id,p.method,p.amountMinor,p.reference??null)
      refunded+=p.amountMinor
    }
    const after=balance()
    check(after===before-returned+refunded)
    authorize()
    db.exec('COMMIT')
    return {returned,refunded,after}
  } finally {
    if(db.isTransaction) db.exec('ROLLBACK')
  }
}
