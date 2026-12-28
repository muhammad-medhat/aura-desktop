import { migrations } from './aura-validation-migrations.mjs'
import { checkHistory } from './migration-history.mjs'

checkHistory(migrations)
console.log('PASS migration history through version ' + migrations.length)
