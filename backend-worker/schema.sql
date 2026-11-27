-- 1. ตารางผู้ใช้งาน (Username / Password ทั่วไป)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  department TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('requester', 'safety')),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 2. ตารางทะเบียนสารเคมีหลัก (เก็บข้อมูล สอ.1, NFPA และลิงก์ไฟล์ใน Google Drive)
CREATE TABLE IF NOT EXISTS chemicals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chemical_name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN ('GENERAL', 'HAZARDOUS_CHEMICAL', 'HAZARDOUS_SUBSTANCE', 'FLAMMABLE')
  ),
  -- ข้อมูล Maximo (ได้มาใน Stage 2) & เลข BEM
  item_name TEXT,
  item_number TEXT UNIQUE,
  bem_sds_no TEXT,

  -- ข้อมูลภาชนะและเกณฑ์จัดเก็บสูงสุด
  container_size REAL NOT NULL,
  max_order REAL NOT NULL,
  unit TEXT NOT NULL,                    -- เช่น 'L', 'kg', 'can'
  flash_point_c REAL,
  storage_class TEXT,                    -- Dropdown รหัสประเภทสารบนป้าย NFPA (เช่น '10 | ของเหลวติดไฟ...')

  -- ข้อมูล Google Drive
  drive_folder_id TEXT,
  sds_file_url TEXT,                     -- ลิงก์สาธารณะสำหรับสร้าง QR Code บนป้าย NFPA
  photo_file_url TEXT,
  extra_doc_url TEXT,                    -- ใบอนุญาตชนิดที่ 3 / เอกสาร PHA
  sor_or_1_doc_url TEXT,
  nfpa_pdf_url TEXT,

  -- ข้อมูลเอกสาร (เก็บเป็น JSON เพื่อให้หน้าเว็บดึงไปแสดงแยกช่องและแก้ไขได้อิสระ)
  sor_or_1_json TEXT,                    -- JSON 16 หัวข้อภาษาไทยของ สอ.1
  ghs_codes_json TEXT DEFAULT '[]',      -- เช่น '["GHS02","GHS07"]'
  ppe_json TEXT DEFAULT '[]',            -- Checkbox PPE 4 รายการบนป้าย NFPA
  emergency_json TEXT DEFAULT '{}',      -- First Aid, Warning, Fire, Spill

  -- ค่า NFPA 704 (อนุญาตให้เป็น NULL ห้าม AI เดาเองถ้าไม่มีใน SDS)
  nfpa_health INTEGER,
  nfpa_flammability INTEGER,
  nfpa_instability INTEGER,
  nfpa_special TEXT,

  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'REGISTERED')),
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 3. ตารางคำขอขึ้นทะเบียน / สั่งซื้อสารเคมี (Track สถานะทั้งสารใหม่ 2 ช่วง และสารเดิม)
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,                   -- เช่น REQ-20261127-001
  request_type TEXT NOT NULL CHECK (
    request_type IN ('NEW', 'EXISTING_QUOTA', 'EXISTING_INCREASE')
  ),
  chemical_id INTEGER NOT NULL,
  requester_id INTEGER NOT NULL,
  requester_name TEXT NOT NULL,
  requester_email TEXT NOT NULL,
  department TEXT NOT NULL,
  purpose TEXT NOT NULL,

  category TEXT NOT NULL,
  container_size REAL NOT NULL,
  max_order REAL NOT NULL,
  unit TEXT NOT NULL,
  total_quantity REAL NOT NULL,          -- container_size * max_order
  exceeds_threshold INTEGER DEFAULT 0,   -- 1 = เกิน 5 L/kg (Flammable) หรือ 20 L/kg (Hazardous)
  threshold_warning TEXT,

  status TEXT NOT NULL CHECK (status IN (
    'PENDING_SAFETY_STAGE1',             -- รอ Safety ตรวจ/ออก สอ.1 และอนุมัติซื้อ
    'REVISION_REQUIRED',                 -- ตีกลับให้ผู้ขอแก้ไข/แนบไฟล์เพิ่ม
    'REJECTED',                          -- ไม่อนุมัติ
    'APPROVED_WAITING_MAXIMO',           -- Safety อนุมัติสั่งซื้อแล้ว รอผู้ขอกรอกเลข Maximo
    'WAITING_SAFETY_NFPA',               -- ผู้ขออัปเดตเลข Maximo แล้ว รอ Safety ออกป้าย NFPA
    'COMPLETED'                          -- ออกป้าย NFPA / อนุมัติสารเดิมเสร็จสมบูรณ์
  )),
  review_note TEXT,                      -- เหตุผลกรณีตีกลับ/ไม่อนุมัติ หรือหมายเหตุจาก Safety
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (chemical_id) REFERENCES chemicals(id),
  FOREIGN KEY (requester_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
CREATE INDEX IF NOT EXISTS idx_chemicals_item_number ON chemicals(item_number);
