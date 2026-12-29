export const securityAuditMigration = {
  version: 15,
  name: 'Record security and employee account events',
  sql: `
    CREATE TABLE security_audit (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      action TEXT NOT NULL CHECK (action IN (
        'login','logout','ended','lockManual','lockIdle','lockSystem','unlock',
        'password','create','edit','activate','deactivate','reset'
      )),
      outcome TEXT NOT NULL CHECK (outcome IN ('success','failure','blocked')),
      actor_id INTEGER,
      actor_name TEXT,
      target_id INTEGER,
      target_name TEXT,
      old_role TEXT CHECK (old_role IN ('manager','cashier')),
      new_role TEXT CHECK (new_role IN ('manager','cashier'))
    ) STRICT;
    CREATE INDEX security_audit_action ON security_audit(action,id);
    CREATE INDEX security_audit_outcome ON security_audit(outcome,id);
    CREATE TRIGGER security_audit_no_change BEFORE UPDATE ON security_audit
      BEGIN SELECT RAISE(ABORT,'Audit entries are read only'); END;
    CREATE TRIGGER security_audit_no_delete BEFORE DELETE ON security_audit
      BEGIN SELECT RAISE(ABORT,'Audit entries are read only'); END;
  `
} as const
