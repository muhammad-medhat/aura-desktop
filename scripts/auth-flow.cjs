// Runs in a new disposable shop only. Keep self-contained for the sandboxed renderer.
module.exports = async function exercise(window, edition) {
  const a=window.auraBackup, setup=window.auraSetup
  const expect=(value,label)=>{if(!value) throw Error('Native check failed: '+label)}
  for (const key of ['electron','api','require','ipcRenderer','process']) {
    expect(!(key in window),'unexpected global ' + key)
  }
  function methods(bridge,names) {
    expect(bridge && Object.keys(bridge).sort().join(',')===names.sort().join(','),'bridge methods')
    expect(names.every(key=>typeof bridge[key]==='function'),'bridge method types')
  }
  const auth = window.auraAuth
  methods(auth,['changePassword','login','logout','getSession','lock','unlock','getPermissions','onSessionChanged'])
  methods(window.auraEdition,['getInfo'])
  methods(setup,['getStartupState','completeSetup'])
  methods(a,['unlock','lock','listBackups','getHistory','createManualBackup','previewRestore',
    'restoreBackup','getSchedule','setSchedule','previewRetention'])
  expect((await window.auraEdition.getInfo()).edition===edition,'edition bridge')
  expect((await a.listBackups()).code==='FORBIDDEN','locked')
  expect((await setup.getStartupState()).state?.screen==='setup','empty fixture')
  const password=crypto.randomUUID()
  const account={username:'fixture',displayName:'Test Owner',password,storeNameAr:'متجر تجريبي',
    storeNameEn:'Test Shop',phone:'',address:'',taxNumber:'',currency:'EGP'}
  expect((await setup.completeSetup(account)).ok,'setup')
  expect((await auth.getSession()).state?.status === 'signedOut','initial session')
  const events = []
  const stop = auth.onSessionChanged((...args) => events.push(args))
  const login = await auth.login({username:account.username,password})
  expect(login.ok && login.state.user.role === 'admin','administrator login')
  methods(window.auraAudit,['list'])
  const audit = await window.auraAudit.list({})
  if (edition==='pro') expect(audit.ok && audit.rows.some(r=>r.action==='login'),'Pro audit access')
  else expect(audit.code==='FORBIDDEN','standard audit restriction')
  const staff = window.auraStaff
  methods(staff,['list','create','edit','setActive','resetPassword'])
  const profile = {username:'worker',role:'cashier',displayName:'Test cashier'}
  const added = await staff.create({...profile,password:crypto.randomUUID()})
  expect(added.ok && added.users.length===1,'create staff')
  const staffId = added.users[0].id
  expect((await staff.edit({...profile,id:staffId,role:'manager'})).users[0].role==='manager','edit staff')
  expect(!(await staff.setActive({id:staffId,active:false})).users[0].active,'deactivate staff')
  const temporary = crypto.randomUUID()
  expect((await staff.resetPassword({id:staffId,password:temporary})).ok,'reset staff password')
  expect((await staff.setActive({id:staffId,active:true})).users[0].active,'activate staff')
  const rights = await auth.getPermissions()
  expect(rights.ok && rights.permissions.includes('users.manage') &&
    rights.permissions.includes('expenses.manage')===(edition==='pro'),'edition permissions')
  expect((await auth.lock()).state?.status === 'locked','session locked')
  expect((await staff.list()).code==='FORBIDDEN','locked staff access')
  expect((await auth.getPermissions()).permissions?.length === 0,'no locked permissions')
  expect((await auth.unlock(password)).state?.status === 'authenticated','session unlocked')
  expect((await auth.logout()).state?.status === 'signedOut','session ended')
  for(let i=0;i<100 && events.length<4;i++) await new Promise(resolve=>setTimeout(resolve,20))
  stop()
  expect(events.every(args=>args.length===1) && events.map(args=>args[0].status).join(',') ===
    'authenticated,locked,authenticated,signedOut','public session events')
  expect(!JSON.stringify([login,events]).includes(password) &&
    !JSON.stringify([login,events]).includes('passwordHash'),'no password data')
  const first = await auth.login({username:profile.username,password:temporary})
  expect(first.ok && first.state.mustChangePassword===true,'mandatory password change')
  expect((await auth.getPermissions()).permissions.length===0,'no temporary permissions')
  expect((await a.unlock(account.username,password)).code==='FORBIDDEN','no temporary backup access')
  const personal = crypto.randomUUID()
  const completed = await auth.changePassword({currentPassword:temporary,newPassword:personal})
  expect(completed.ok && completed.state.status==='signedOut','mandatory change ends session')
  const normal = await auth.login({username:profile.username,password:personal})
  expect(normal.ok && !normal.state.mustChangePassword,'personal password accepted')
  expect((await auth.getPermissions()).permissions.includes('sales.create'),'manager access restored')
  expect((await staff.list()).code==='FORBIDDEN','manager staff restriction')
  expect((await window.auraAudit.list({})).code==='FORBIDDEN','manager audit restriction')
  expect((await a.unlock(account.username,password)).code==='FORBIDDEN','manager backup restriction')
  await auth.logout()
  expect((await a.listBackups()).code==='FORBIDDEN','separate backup authorization')
  expect((await a.unlock(account.username,password)).ok,'unlock')
  const result=await a.createManualBackup()
  expect(result.ok && result.data.kind==='manual','create')
  const id=result.data.id
  expect((await a.listBackups()).data.some(b=>b.id===id),'list')
  expect((await a.getHistory({kind:'manual'})).data.length===1,'history')
  expect((await a.previewRestore(id)).data?.backup?.id===id,'validated preview')
  expect((await a.getSchedule()).ok,'schedule')
  const plan=await a.previewRetention()
  expect(plan.ok && !('token' in plan.data) && plan.data.entries.some(e=>e.id===id && e.action==='keep'),'retention')
  await a.lock()
  expect((await a.createManualBackup()).code==='FORBIDDEN','relock')
  const newPassword = crypto.randomUUID()
  expect((await auth.login({username:account.username,password})).ok,'login before change')
  expect((await a.unlock(account.username,password)).ok,'authorize backup before change')
  const changed = await auth.changePassword({ currentPassword:password, newPassword })
  expect(changed.ok && changed.state.status === 'signedOut','password change signs out')
  expect((await a.listBackups()).code==='FORBIDDEN','old backup access revoked')
  expect((await auth.login({username:account.username,password})).code==='INVALID_CREDENTIALS','old password rejected')
  expect((await auth.login({username:account.username,password:newPassword})).ok,'replacement password accepted')
  const employee={username:'second',displayName:'Cashier',role:'cashier',password:crypto.randomUUID()}
  const addedCashier=await staff.create(employee)
  expect(addedCashier.ok,'cashier created')
  const cashierId=addedCashier.users.find(u=>u.username===employee.username).id
  await auth.logout()
  const ticket=await auth.login({username:employee.username,password:employee.password})
  expect(ticket.state?.mustChangePassword,'new cashier restricted')
  const chosen=crypto.randomUUID()
  expect((await auth.changePassword({currentPassword:employee.password,newPassword:chosen})).ok,'cashier password changed')
  expect((await auth.login({username:employee.username,password:chosen})).ok,'cashier sign in')
  const cashierRights=(await auth.getPermissions()).permissions
  expect(cashierRights.includes('sales.create') && !cashierRights.includes('reports.view'),'cashier permissions')
  expect((await staff.list()).code==='FORBIDDEN','cashier staff restriction')
  expect((await window.auraAudit.list({})).code==='FORBIDDEN','cashier audit restriction')
  await auth.logout()
  expect((await auth.login({username:account.username,password:newPassword})).ok,'owner returns')
  expect((await staff.setActive({id:cashierId,active:false})).ok,'disable cashier')
  if (edition==='pro') {
    const report=await window.auraAudit.list({action:'deactivate',search:employee.username})
    expect(report.ok && report.rows[0]?.actor===account.username,'audit actor and target')
  }
  await auth.logout()
  expect((await auth.login({username:employee.username,password:chosen})).code==='INVALID_CREDENTIALS','disabled cashier denied')
  expect((await auth.getSession()).state?.status==='signedOut','ends signed out')
  return 'ok'
}
