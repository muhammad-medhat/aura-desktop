export const customerStatusMigration = {
  version: 17,
  name: 'Protect customer archival and new invoice assignments',
  sql: `
    CREATE TRIGGER customer_require_settled BEFORE UPDATE OF is_active ON customers
    WHEN OLD.is_active=1 AND NEW.is_active=0 AND EXISTS (
      SELECT 1 FROM sale_balances WHERE customer_id=OLD.id AND balance_minor<>0
    )
    BEGIN SELECT RAISE(ABORT,'Unsettled customer invoices'); END;

    CREATE TRIGGER sale_require_active_customer BEFORE INSERT ON sales
    WHEN NEW.customer_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM customers WHERE id=NEW.customer_id AND is_active=1
    )
    BEGIN SELECT RAISE(ABORT,'Customer unavailable for checkout'); END;
  `
} as const
