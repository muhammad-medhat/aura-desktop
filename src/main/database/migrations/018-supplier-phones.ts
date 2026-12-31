// Keep this migration self-contained. Restore and protected startup replay SQL directly.
const ascii = Array.from('٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹').reduce(
  (sql, digit, i) => `replace(${sql},'${digit}','${i % 10}')`, 'phone'
)

function canonical(value: string): string {
  return `instr(${value},char(0))=0 AND (
    (length(${value}) BETWEEN 7 AND 15 AND ${value} NOT GLOB '*[^0-9]*'
      AND substr(${value},1,2)<>'00')
    OR (length(${value}) BETWEEN 8 AND 16 AND ${value} GLOB '+[1-9]*'
      AND substr(${value},2) NOT GLOB '*[^0-9]*')
  )`
}

export const supplierPhonesMigration = {
  version: 18,
  name: 'Normalize and reserve supplier phone numbers',
  sql: `
    CREATE TABLE supplier_phone_stage_018 (
      id INTEGER PRIMARY KEY,
      raw TEXT NOT NULL,
      normalized TEXT,
      CONSTRAINT invalid_supplier_phone CHECK (
        instr(raw,char(0))=0 AND length(raw)<=40 AND
        (trim(raw)='' OR (
          trim(raw) NOT GLOB '*[^0-9+ -]*' AND
          substr(trim(raw),2) NOT GLOB '*+*' AND
          trim(raw) NOT GLOB '*[ -][ -]*' AND
          trim(raw) NOT GLOB '*+[ -]*' AND
          trim(raw) NOT GLOB '-*' AND trim(raw) NOT GLOB '*-'
        ))
      ),
      CONSTRAINT invalid_normalized_phone CHECK (normalized IS NULL OR (${canonical('normalized')})),
      UNIQUE(normalized)
    ) STRICT;

    WITH translated AS (
      SELECT id, ${ascii} AS raw FROM suppliers WHERE phone IS NOT NULL
    ), compact AS (
      SELECT id,raw,replace(replace(raw,' ',''),'-','') AS digits FROM translated
    )
    INSERT INTO supplier_phone_stage_018(id,raw,normalized)
      SELECT id,raw,CASE WHEN digits='' THEN NULL
        WHEN substr(digits,1,2)='00' THEN '+' || substr(digits,3)
        ELSE digits END FROM compact;

    UPDATE suppliers SET phone=(
      SELECT normalized FROM supplier_phone_stage_018 WHERE id=suppliers.id
    ) WHERE phone IS NOT NULL;
    DROP TABLE supplier_phone_stage_018;
    CREATE UNIQUE INDEX uq_suppliers_phone_present ON suppliers(phone) WHERE phone IS NOT NULL;

    CREATE TRIGGER supplier_phone_insert BEFORE INSERT ON suppliers
    WHEN NEW.phone IS NOT NULL AND NOT (${canonical('NEW.phone')})
    BEGIN SELECT RAISE(ABORT,'Invalid supplier phone'); END;
    CREATE TRIGGER supplier_phone_update BEFORE UPDATE OF phone ON suppliers
    WHEN NEW.phone IS NOT NULL AND NOT (${canonical('NEW.phone')})
    BEGIN SELECT RAISE(ABORT,'Invalid supplier phone'); END;
    -- OR REPLACE must not delete another supplier to claim its number.
    CREATE TRIGGER supplier_phone_claim_insert BEFORE INSERT ON suppliers
    WHEN NEW.phone IS NOT NULL AND EXISTS (SELECT 1 FROM suppliers WHERE phone=NEW.phone)
    BEGIN SELECT RAISE(ABORT,'Duplicate supplier phone'); END;
    CREATE TRIGGER supplier_phone_claim_update BEFORE UPDATE OF phone ON suppliers
    WHEN NEW.phone IS NOT NULL AND EXISTS (SELECT 1 FROM suppliers WHERE phone=NEW.phone AND id<>OLD.id)
    BEGIN SELECT RAISE(ABORT,'Duplicate supplier phone'); END;
  `
} as const
