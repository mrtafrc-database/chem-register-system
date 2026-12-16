export interface Env {
  DB: D1Database;
  FRONTEND_ORIGIN: string;
  JWT_SECRET: string;
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string; // ไม่บังคับ: ตั้งใน Variables เพื่อเปลี่ยนโมเดลโดยไม่ต้องแก้โค้ด
  GAS_WEBHOOK_URL: string;
  GAS_SHARED_SECRET: string;
  // อีเมล: ส่งผ่าน Power Automate (When an HTTP request is received) — ตั้งเป็น Secret ทั้งหมด
  FLOW_EMAIL_URL: string;     // HTTP POST URL ของ flow
  FLOW_SHARED_SECRET?: string; // ไม่บังคับ: ส่งไปใน body ให้ flow ตรวจ
  SAFETY_EMAIL?: string;      // ไม่บังคับ: ถ้าไม่ตั้ง flow จะเป็นคนกำหนดผู้รับเอง
  APP_URL?: string;           // ลิงก์เข้าแอพ (ไม่บังคับ)
}

type ChemCategory = 'GENERAL' | 'HAZARDOUS_CHEMICAL' | 'HAZARDOUS_SUBSTANCE' | 'FLAMMABLE';

// --- 1. Helper: คำนวณเกณฑ์จัดเก็บ (5 L/kg สำหรับสารไวไฟ, 20 L/kg สำหรับสารอันตราย) ---
function evaluateStorageThreshold(category: ChemCategory, containerSize: number, maxOrder: number) {
  const totalQty = Number((containerSize * maxOrder).toFixed(2));
  if (category === 'FLAMMABLE' && totalQty > 5) {
    return {
      totalQty,
      exceeds: 1,
      warning: `ปริมาณรวม ${totalQty} เกินเกณฑ์สารไวไฟ (> 5 L/kg): ต้องจัดเก็บใน Dangerous Goods Store และแนบเอกสารประเมินความเสี่ยง (PHA)`
    };
  }
  if ((category === 'HAZARDOUS_CHEMICAL' || category === 'HAZARDOUS_SUBSTANCE') && totalQty > 20) {
    return {
      totalQty,
      exceeds: 1,
      warning: `ปริมาณรวม ${totalQty} เกินเกณฑ์สารอันตราย (> 20 L/kg): ต้องจัดเก็บใน Dangerous Goods Store และแนบเอกสารประเมินความเสี่ยง (PHA)`
    };
  }
  return { totalQty, exceeds: 0, warning: null };
}

// Location จัดเก็บสารเคมีที่ผู้ขอเลือกได้ (ต้องตรงกับ STORAGE_LOCATIONS ใน index.html)
const STORAGE_LOCATIONS = ['OGST', 'DGST', 'ODST', 'OOST'];

// คำขอสารเคมีเดิม: ขอเพิ่มปริมาณสูงสุด / ขอเพิ่มพื้นที่จัดเก็บ (ใช้ขั้นตอน BEM เหมือนสารเคมีใหม่ + มีขั้นตอน Store)
function isExistingFlow(requestType: unknown): boolean {
  return requestType === 'EXISTING_INCREASE' || requestType === 'EXISTING_AREA';
}

// เอกสารที่ Safety เลือกขอจากแผนก (กรณีสารเคมีอันตราย)
const DOC_LABELS: Record<string, string> = {
  bem_form: 'แบบฟอร์มขอขึ้นทะเบียนสารเคมีอันตราย BEM (FAZ-BEM-00000-Z9002-A) ที่ลงนามแล้ว',
  license_type3: 'สำเนาเอกสารวัตถุอันตรายชนิดที่ 3 (ใบสำคัญการขึ้นทะเบียน / ใบรับแจ้ง / ใบอนุญาตจาก Supplier)',
  pha: 'เอกสารประเมินความเสี่ยง PHA (แบบฟอร์ม PHA ของ BEM) พร้อมการทบทวนโดย EMT',
  emergency_plan: 'แผนฉุกเฉินกรณีสารเคมีหกรั่วไหล หรือไฟไหม้'
};
const EXTRA_DOC_KEY = 'other';

function parseJson<T>(str: unknown, fallback: T): T {
  try { return str ? (JSON.parse(String(str)) as T) : fallback; } catch { return fallback; }
}

// แผนก: เทียบแบบไม่สนตัวพิมพ์/ช่องว่าง และใช้ทำรหัสในเลขคำขอ เช่น RST / TRW / TRD
function normDept(d: unknown): string {
  return String(d || '').trim().toUpperCase();
}
function deptCode(d: unknown): string {
  return normDept(d).replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'NA';
}
function sameDept(a: unknown, b: unknown): boolean {
  return normDept(a) !== '' && normDept(a) === normDept(b);
}
function newRequestId(prefix: 'REQ' | 'ORD', dept: unknown): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${deptCode(dept)}-${date}-${Math.floor(100 + Math.random() * 900)}`;
}

function safeFileName(name: string): string {
  return String(name || 'file').replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 100);
}

// --- 2. Helper: เรียก Google Apps Script (จัดการ Google Drive & ส่งอีเมล) ---
async function callAppsScript(env: Env, action: string, payload: Record<string, unknown>) {
  const res = await fetch(env.GAS_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: env.GAS_SHARED_SECRET, action, ...payload })
  });
  const data: any = await res.json();
  if (!data.ok) throw new Error(data.error || 'Apps Script error');
  return data;
}

// --- อีเมล: Worker สร้างหัวข้อ + เนื้อหา HTML เอง แล้วยิง HTTP POST ไปที่ Power Automate flow (ตัว flow แค่ส่งเมลตามที่ได้รับ) ---
function escHtml(v: unknown): string {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ชื่อ event ที่ flow ได้รับ (field "event")
//  NEW_REQUEST, REQUEST_DOCS, DOCS_SUBMITTED, SEND_BEM, BEM_APPROVED, CLOSED  (+ APPROVED, REJECTED, REVISION)
// โทนสีของอีเมลตามสถานะ: ฟ้า=ส่งคำขอใหม่, ส้ม=ขอเอกสาร/แก้ไข, เหลือง=แผนกส่งเอกสารแล้ว, ม่วง=ส่ง BEM, เขียว=อนุมัติ/ปิดงาน, แดง=ไม่อนุมัติ
const EMAIL_THEMES: Record<string, { main: string; soft: string; text: string; onMain: string }> = {
  blue:   { main: '#2563EB', soft: '#DBEAFE', text: '#1E40AF', onMain: '#FFFFFF' },
  orange: { main: '#EA580C', soft: '#FFEDD5', text: '#9A3412', onMain: '#FFFFFF' },
  yellow: { main: '#FACC15', soft: '#FEF9C3', text: '#854D0E', onMain: '#422006' },
  purple: { main: '#7C3AED', soft: '#EDE9FE', text: '#5B21B6', onMain: '#FFFFFF' },
  green:  { main: '#16A34A', soft: '#DCFCE7', text: '#166534', onMain: '#FFFFFF' },
  red:    { main: '#DC2626', soft: '#FEE2E2', text: '#991B1B', onMain: '#FFFFFF' }
};

const EMAIL_EVENTS: Record<string, { event: string; subject: string; title: string; badge: string; theme: string; toSafety?: boolean; toStore?: boolean }> = {
  NEW_REQUEST:    { event: 'NEW_REQUEST',    toSafety: true, theme: 'blue',   subject: '[ส่งคำขอขึ้นทะเบียนสารเคมีใหม่]', title: 'ส่งคำขอขึ้นทะเบียนสารเคมีใหม่', badge: 'รอ Safety ตรวจสอบ' },
  RETURN:         { event: 'REQUEST_DOCS',                   theme: 'orange', subject: '[ขอเอกสารเพิ่มเติม]',              title: 'ขอเอกสารเพิ่มเติมจากแผนก',     badge: 'รอแผนกส่งเอกสาร' },
  DOCS_SUBMITTED: { event: 'DOCS_SUBMITTED', toSafety: true, theme: 'yellow', subject: '[แผนกส่งเอกสารแล้ว]',              title: 'แผนกส่งเอกสารแล้ว',            badge: 'รอ Safety ตรวจสอบอีกครั้ง' },
  SEND_BEM:       { event: 'SEND_BEM',                       theme: 'purple', subject: '[ส่งเอกสารให้ BEM พิจารณา]',        title: 'ส่งเอกสารให้ BEM พิจารณา',      badge: 'รอผลอนุมัติจาก BEM' },
  APPROVE_BEM:    { event: 'BEM_APPROVED',                   theme: 'green',  subject: '[BEM อนุมัติสารเคมี]',              title: 'BEM อนุมัติสารเคมีแล้ว',        badge: 'รอสั่งซื้อและ register ใน Maximo' },
  APPROVE:        { event: 'APPROVED',                       theme: 'green',  subject: '[อนุมัติคำขอสารเคมี]',              title: 'อนุมัติคำขอสารเคมี',            badge: 'อนุมัติแล้ว' },
  REJECT:         { event: 'REJECTED',                       theme: 'red',    subject: '[ไม่อนุมัติคำขอสารเคมี]',           title: 'ไม่อนุมัติคำขอสารเคมี',         badge: 'ไม่อนุมัติ' },
  REVISION:       { event: 'REVISION',                       theme: 'orange', subject: '[แก้ไขข้อมูลคำขอสารเคมี]',          title: 'ส่งกลับเพื่อแก้ไขข้อมูล',        badge: 'รอแผนกแก้ไข' },
  STORE_CONFIRM:   { event: 'STORE_CONFIRM',   toStore: true,  theme: 'blue',   subject: '[รอ Store ยืนยันปริมาณคงเหลือ]',   title: 'รอ Store ยืนยันปริมาณคงเหลือ',  badge: 'รอ Store ยืนยันปริมาณคงเหลือ' },
  STORE_CONFIRMED: { event: 'STORE_CONFIRMED', toSafety: true, theme: 'yellow', subject: '[Store ยืนยันปริมาณคงเหลือแล้ว]',   title: 'Store ยืนยันปริมาณคงเหลือแล้ว',  badge: 'รอ Safety ตรวจสอบเอกสาร' },
  CLOSED:         { event: 'CLOSED',                         theme: 'green',  subject: '[ปิดงาน ขึ้นทะเบียนสารเคมีเสร็จสมบูรณ์]', title: 'ปิดงาน ขึ้นทะเบียนสารเคมีเสร็จสมบูรณ์', badge: 'เสร็จสมบูรณ์' }
};

// ข้อมูลประกอบอีเมลที่ดึงจากฐานข้อมูลล่าสุด (รูปสารเคมี, เอกสารที่ขอ/ส่งแล้ว, ลิงก์ไฟล์)
async function loadEmailContext(env: Env, requestId: unknown): Promise<Record<string, any>> {
  try {
    const row: any = await env.DB.prepare(
      `SELECT r.request_type, r.category, r.requested_docs_json, r.submitted_docs_json,
              r.old_max_order, r.max_order, r.container_size, r.unit, r.location, r.store_remaining_qty, r.store_remaining_unit, r.store_note,
              c.photo_file_url, c.sor_or_1_doc_url, c.nfpa_pdf_url, c.item_name, c.item_number
       FROM requests r JOIN chemicals c ON r.chemical_id = c.id WHERE r.id = ?`
    ).bind(requestId).first();
    if (!row) return {};
    return {
      requestType: row.request_type,
      category: row.category,
      requestedDocKeys: parseJson<string[]>(row.requested_docs_json, []),
      submittedDocKeys: parseJson<any[]>(row.submitted_docs_json, []).map((d: any) => d.key),
      photoUrl: row.photo_file_url || '',
      sorUrl: row.sor_or_1_doc_url || '',
      nfpaUrl: row.nfpa_pdf_url || '',
      itemName: row.item_name || '',
      itemNumber: row.item_number || '',
      oldMaxOrder: row.old_max_order,
      newMaxOrder: row.max_order,
      unit: row.unit,
      location: row.location || '',
      storeRemaining: row.store_remaining_qty,
      storeRemainingUnit: row.store_remaining_unit || row.unit || '',
      storeNote: row.store_note || ''
    };
  } catch {
    return {};
  }
}

// ข้อความปริมาณสำหรับอีเมล/หัวคำขอ
function qtyTextOf(r: any): string {
  if (isExistingFlow(r.request_type)) return `Max Order ${r.max_order} ${r.unit} (ขนาดบรรจุ ${r.container_size} ต่อหน่วย)`;
  return `${r.max_order} x ${r.container_size} ${r.unit}`;
}

function chip(text: string, tone: 'green' | 'orange' | 'blue' | 'grey', href?: string): string {
  const t = {
    green:  ['#DCFCE7', '#166534'],
    orange: ['#FFEDD5', '#9A3412'],
    blue:   ['#DBEAFE', '#1E40AF'],
    grey:   ['#F3F4F6', '#6B7280']
  }[tone];
  const inner = `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${t[0]};color:${t[1]};font-size:12px;font-weight:bold;white-space:nowrap;">${escHtml(text)}</span>`;
  return href ? `<a href="${escHtml(href)}" style="text-decoration:none;">${inner}</a>` : inner;
}

function renderEmail(env: Env, p: Record<string, any>) {
  const meta = EMAIL_EVENTS[String(p.decision)];
  if (!meta) throw new Error(`Unknown email decision: ${p.decision}`);
  const th = EMAIL_THEMES[meta.theme];
  const appUrl = env.APP_URL || `${env.FRONTEND_ORIGIN}/chem-register-system/`;
  const FONT = 'font-family:Tahoma,Geneva,sans-serif;';
  const decision = String(p.decision);
  const isExisting = isExistingFlow(p.requestType);
  const existingLabel = p.requestType === 'EXISTING_AREA' ? 'ขอเพิ่มพื้นที่จัดเก็บ' : 'ขอเพิ่มปริมาณสูงสุด (Max Order)';
  let title = meta.title;
  let badge = meta.badge;
  if (isExisting) {
    if (decision === 'NEW_REQUEST') title = `ส่งคำขอ${existingLabel}`;
    if (decision === 'APPROVE_BEM') badge = 'สั่งซื้อได้ · รอ Safety ทำป้าย NFPA';
    if (decision === 'CLOSED') title = `ปิดงาน คำขอ${existingLabel}เสร็จสมบูรณ์`;
  }

  // ข้อความแนะนำขั้นตอนถัดไป
  let nextTitle = 'ขั้นตอนถัดไป';
  let nextHtml = 'กรุณาเข้าสู่ระบบเพื่อตรวจสอบรายละเอียด';
  switch (decision) {
    case 'NEW_REQUEST': nextHtml = 'กรุณาเข้าสู่ระบบเพื่อตรวจสอบคำขอและเลือกประเภทสารเคมี'; break;
    case 'RETURN': nextHtml = 'กรุณาเข้าสู่ระบบ กรอกข้อมูลที่ขาด กด Generate แบบฟอร์ม BEM พิมพ์และเซ็นชื่อ แนบเอกสารตามรายการด้านล่าง แล้วกด Submit กลับมาที่ Safety'; break;
    case 'DOCS_SUBMITTED': nextHtml = 'กรุณาตรวจเอกสารและจัดทำ สอ.1 แล้วกด <b>รอ BEM อนุมัติ</b> (เอกสารครบ) หรือ <b>ขอเอกสารเพิ่มจากแผนก</b> (เอกสารไม่ครบ)'; break;
    case 'SEND_BEM': nextHtml = 'Safety ได้ส่งเอกสารให้ BEM พิจารณาแล้ว เมื่อ BEM อนุมัติ ระบบจะแจ้งอีกครั้ง'; break;
    case 'STORE_CONFIRM': nextHtml = 'กรุณาเข้าสู่ระบบ ตรวจสอบรายการและกรอก <b>ปริมาณคงเหลือ</b> แล้วกดยืนยัน เพื่อส่งต่อให้ Safety ตรวจเอกสาร'; break;
    case 'STORE_CONFIRMED': nextHtml = 'Store ยืนยันปริมาณคงเหลือแล้ว กรุณาตรวจเอกสารแล้วกด <b>รอ BEM อนุมัติ</b> (เอกสารครบ) หรือ <b>ขอเอกสารเพิ่มจากแผนก</b> (เอกสารไม่ครบ)'; break;
    case 'APPROVE_BEM': case 'APPROVE':
      if (isExisting) { nextHtml = 'BEM อนุมัติแล้ว <b>แผนกสามารถสั่งซื้อได้</b> และ Safety จะจัดทำป้าย NFPA 704 ต่อไป'; break; }
      nextHtml = 'กรุณาสั่งซื้อและ <b>register item ใน Maximo</b> จากนั้นกลับเข้ามาอัปเดต <b>Item Name / Item Number</b> ในระบบ เพื่อให้ Safety จัดทำป้าย NFPA 704 ต่อไป'; break;
    case 'CLOSED': nextTitle = 'สรุปผล'; nextHtml = isExisting ? 'ดำเนินการตามคำขอและออกป้าย NFPA 704 เรียบร้อยแล้ว' : 'ขึ้นทะเบียนสารเคมีและออกป้าย NFPA 704 เรียบร้อยแล้ว'; break;
    case 'REVISION': nextHtml = 'กรุณาเข้าสู่ระบบเพื่อแก้ไขข้อมูล/เอกสารตามหมายเหตุของ Safety แล้วส่งกลับ'; break;
    case 'REJECT': nextTitle = 'สรุปผล'; nextHtml = 'คำขอนี้ไม่ได้รับการอนุมัติ ดูเหตุผลในหมายเหตุด้านล่าง'; break;
  }

  const row = (label: string, value: string) =>
    `<tr><td style="padding:9px 14px;width:150px;background:#F9FAFB;border-bottom:1px solid #E5E7EB;color:#6B7280;font-size:13px;vertical-align:top;">${label}</td>` +
    `<td style="padding:9px 14px;border-bottom:1px solid #E5E7EB;color:#111827;font-size:14px;">${value}</td></tr>`;

  const photo = p.photoUrl
    ? `<a href="${escHtml(p.photoUrl)}" style="color:${th.text};font-weight:bold;">เปิดดูรูปสารเคมี</a>`
    : '<span style="color:#9CA3AF;">ไม่มีรูปแนบ</span>';
  const infoRows =
    row('สารเคมี', `<b>${escHtml(p.chemicalName || '-')}</b>`) +
    row('รูปสารเคมี', photo) +
    row('ผู้ขอ', `${escHtml(p.requesterName)}${p.department ? ` (${escHtml(p.department)})` : ''}`) +
    row('ปริมาณที่ขอ', escHtml(p.quantityText)) +
    row('วัตถุประสงค์', escHtml(p.purpose)) +
    (isExisting ? row('ประเภทคำขอ', escHtml(existingLabel)) : '') +
    (isExisting && p.requestType === 'EXISTING_INCREASE' ? row('Max Order', `${escHtml(p.oldMaxOrder ?? '-')} → <b>${escHtml(p.newMaxOrder ?? '-')}</b> ${escHtml(p.unit || '')}`) : '') +
    (isExisting && p.location ? row('Location', `<b>${escHtml(p.location)}</b>`) : '') +
    (isExisting && p.storeRemaining !== null && p.storeRemaining !== undefined && p.storeRemaining !== ''
      ? row('ปริมาณคงเหลือ (Store)', `<b>${escHtml(p.storeRemaining)}</b> ${escHtml(p.storeRemainingUnit || '')}${p.storeNote ? ' — ' + escHtml(p.storeNote) : ''}`) : '') +
    (p.itemNumber ? row('Item Number', `<b>${escHtml(p.itemNumber)}</b>${p.itemName ? ' — ' + escHtml(p.itemName) : ''}`) : '');

  // ตารางเอกสารที่ต้องการ (เฉพาะสารเคมีใหม่ที่ไม่ใช่ General และเริ่มขอเอกสารแล้ว)
  let docsSection = '';
  const showDocs = (isExisting && !['NEW_REQUEST', 'STORE_CONFIRM'].includes(decision)) ||
    (p.requestType === 'NEW' && p.category && p.category !== 'GENERAL' && decision !== 'NEW_REQUEST');
  if (showDocs) {
    const req: string[] = p.requestedDocKeys || [];
    const sub: string[] = p.submittedDocKeys || [];
    const docRows: string[] = [];
    let n = 0;
    const addRow = (label: string, statusHtml: string) => {
      n += 1;
      docRows.push(`<tr><td style="padding:9px 14px;width:36px;border-bottom:1px solid #E5E7EB;color:#6B7280;font-size:13px;text-align:center;">${n}</td>` +
        `<td style="padding:9px 14px;border-bottom:1px solid #E5E7EB;color:#111827;font-size:14px;">${escHtml(label)}</td>` +
        `<td style="padding:9px 14px;width:140px;border-bottom:1px solid #E5E7EB;text-align:center;">${statusHtml}</td></tr>`);
    };
    for (const k of Object.keys(DOC_LABELS)) {
      const label = DOC_LABELS[k];
      if (!req.includes(k)) addRow(label, '<span style="color:#9CA3AF;">-</span>');
      else if (sub.includes(k) && decision !== 'RETURN') addRow(label, chip('ส่งแล้ว', 'green'));
      else addRow(label, chip('รอแผนกส่ง', 'orange'));
    }
    const sorDone = ['APPROVE_BEM', 'APPROVE', 'CLOSED'].includes(decision);
    const sorWip = ['DOCS_SUBMITTED', 'SEND_BEM'].includes(decision);
    if (!isExisting) addRow('สอ.1', sorDone ? chip('เสร็จแล้ว', 'green', p.sorUrl || undefined) : sorWip ? chip('กำลังทำ', 'blue') : chip('รอดำเนินการ', 'grey'));
    addRow('ป้าย NFPA 704',
      decision === 'CLOSED' ? chip('เสร็จแล้ว', 'green', p.nfpaUrl || undefined)
      : decision === 'APPROVE_BEM' ? (isExisting ? chip('รอ Safety ทำป้าย', 'orange') : chip('รอ Item Number', 'orange'))
      : chip('รอดำเนินการ', 'grey'));
    docsSection = `
<tr><td style="padding:22px 28px 0 28px;${FONT}">
  <div style="font-size:15px;font-weight:bold;color:#111827;margin-bottom:8px;">เอกสารที่ต้องการ</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:8px;border-collapse:separate;overflow:hidden;">
    <tr style="background:${th.soft};"><td style="padding:8px 14px;text-align:center;font-size:12px;color:${th.text};font-weight:bold;">#</td><td style="padding:8px 14px;font-size:12px;color:${th.text};font-weight:bold;">รายการ</td><td style="padding:8px 14px;text-align:center;font-size:12px;color:${th.text};font-weight:bold;">สถานะ</td></tr>
    ${docRows.join('')}
  </table>
</td></tr>`;
  }

  const remark = p.reviewNote
    ? `<tr><td style="padding:18px 28px 0 28px;${FONT}"><div style="border-left:4px solid ${th.main};background:${th.soft};padding:10px 14px;border-radius:4px;color:${th.text};font-size:14px;"><b>หมายเหตุจาก Safety:</b> ${escHtml(p.reviewNote)}</div></td></tr>`
    : '';

  const greet = meta.toSafety ? 'เรียน เจ้าหน้าที่ Safety' : meta.toStore ? 'เรียน เจ้าหน้าที่ Store' : `เรียน ${escHtml(p.requesterName)}`;
  const html = `<div style="background:#F3F4F6;padding:24px 12px;${FONT}">
<table role="presentation" align="center" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#FFFFFF;border-radius:10px;border-collapse:separate;overflow:hidden;border:1px solid #E5E7EB;">
<tr><td style="background:${th.main};padding:22px 28px;color:${th.onMain};${FONT}">
  <div style="font-size:12px;letter-spacing:.5px;opacity:.9;">ระบบลงทะเบียน-สั่งซื้อสารเคมี</div>
  <div style="font-size:21px;font-weight:bold;margin-top:4px;">${escHtml(title)}</div>
  <div style="font-size:13px;margin-top:6px;opacity:.95;">เลขที่คำขอ ${escHtml(p.requestId)}</div>
</td></tr>
<tr><td style="background:${th.soft};padding:10px 28px;color:${th.text};font-size:14px;${FONT}"><b>สถานะ:</b> ${escHtml(badge)}</td></tr>
<tr><td style="padding:22px 28px 0 28px;color:#111827;font-size:14px;${FONT}">${greet}</td></tr>
<tr><td style="padding:22px 28px 0 28px;${FONT}">
  <div style="font-size:15px;font-weight:bold;color:#111827;margin-bottom:8px;">ข้อมูลคำขอ</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:8px;border-collapse:separate;overflow:hidden;">${infoRows}</table>
</td></tr>${docsSection}${remark}
<tr><td style="padding:18px 28px 0 28px;${FONT}"><div style="font-size:15px;font-weight:bold;color:#111827;margin-bottom:6px;">${nextTitle}</div><div style="font-size:14px;line-height:1.6;color:#374151;">${nextHtml}</div></td></tr>
<tr><td style="padding:22px 28px 26px 28px;${FONT}"><a href="${escHtml(appUrl)}" style="display:inline-block;background:${th.main};color:${th.onMain};text-decoration:none;font-weight:bold;font-size:14px;padding:11px 26px;border-radius:6px;">เปิดระบบ</a></td></tr>
<tr><td style="background:#F9FAFB;padding:14px 28px;border-top:1px solid #E5E7EB;color:#9CA3AF;font-size:12px;${FONT}">อีเมลนี้ส่งอัตโนมัติจากระบบลงทะเบียน-สั่งซื้อสารเคมี กรุณาอย่าตอบกลับ</td></tr>
</table></div>`;

  // บังคับฟอนต์ Tahoma ทุกองค์ประกอบ (ตารางในอีเมลบางโปรแกรมไม่สืบทอดฟอนต์จากตัวแม่) ขนาดตัวอักษรคงตามเดิม
  const finalHtml = html.replace(/style="/g, 'style="font-family:Tahoma,Geneva,sans-serif;');

  const safety = env.SAFETY_EMAIL || '';
  return {
    event: meta.event,
    notifyDept: !meta.toSafety && !meta.toStore,
    notifyStore: !!meta.toStore, // true = flow ส่งถึงผู้ใช้ฝ่าย Store (Sections Title = STR)
    to: meta.toSafety ? safety : (meta.toStore ? '' : (p.to || '')),
    cc: meta.toSafety ? '' : safety,
    subject: `${meta.subject} ${p.chemicalName ? p.chemicalName + ' — ' : ''}เลขคำขอ ${p.requestId}`,
    html: finalHtml
  };
}

async function chemNameOf(env: Env, chemicalId: unknown): Promise<string> {
  const row: any = await env.DB.prepare('SELECT chemical_name FROM chemicals WHERE id = ?').bind(chemicalId).first();
  return row ? row.chemical_name : '';
}

// ส่งอีเมลผ่าน Power Automate แบบไม่ให้ความล้มเหลวของอีเมลทำให้การเปลี่ยนสถานะที่บันทึกแล้วดูเหมือนล้มเหลว
async function safeEmail(env: Env, payload: Record<string, unknown>): Promise<string | null> {
  try {
    if (!env.FLOW_EMAIL_URL) throw new Error('ยังไม่ได้ตั้งค่า FLOW_EMAIL_URL');
    const ctx = await loadEmailContext(env, payload.requestId);
    const mail = renderEmail(env, { ...ctx, ...payload });
    const res = await fetch(env.FLOW_EMAIL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: env.FLOW_SHARED_SECRET || '',
        ...mail,
        requestId: payload.requestId,
        requesterName: payload.requesterName,
        chemicalName: payload.chemicalName || '',
        requesterEmail: String(payload.to || payload.requesterEmail || ''), // อีเมลผู้ยื่นคำขอ (ใช้ใน flow)
        department: normDept(payload.department) // Title ใน SharePoint List Sections
      })
    });
    if (!res.ok) {
      const url = String(env.FLOW_EMAIL_URL);
      const detail = (await res.text().catch(() => '')).slice(0, 150);
      // แสดงเฉพาะโดเมนและ 6 ตัวท้ายของลิงก์ เพื่อเทียบว่าตรงกับลิงก์ที่ตั้งไว้หรือไม่ (ไม่เปิดเผยลิงก์เต็ม)
      throw new Error(`Flow HTTP ${res.status} [url: ${new URL(url).host} ...${url.slice(-6)}, len ${url.length}] ${detail}`);
    }
    return null;
  } catch (err: any) {
    return `บันทึกสำเร็จ แต่ส่งอีเมลไม่สำเร็จ: ${err.message}`;
  }
}

// ข้อมูล สอ.1 / NFPA ว่างเปล่า (ใช้ตอนยื่นคำขอใหม่ที่ยังไม่ให้ AI อ่าน SDS และเป็นค่าสำรองเมื่อ AI อ่านไม่ได้)
function emptyAiData() {
  return {
    sor_or_1: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`section_${i + 1}`, ''])) as Record<string, string>,
    ghs_codes: [] as string[],
    ppe: [] as string[],
    flash_point_c: null as number | null,
    nfpa: { health: null as number | null, flammability: null as number | null, instability: null as number | null, special: null as string | null },
    emergency: { eye: '', skin: '', ingestion: '', inhalation: '', warning: '', fire: '', spill: '' },
    ai_warning: null as string | null
  };
}

// --- 3. Helper: ใช้ Gemini API อ่าน SDS (PDF) แปลไทย 16 ข้อ + ห้ามเดาค่า NFPA ---
async function extractSdsWithGemini(env: Env, pdfBase64: string) {
  const emptyFallback = emptyAiData();

  try {
    const prompt = `คุณคือผู้เชี่ยวชาญด้านความปลอดภัยสารเคมี (EHS) อ่านไฟล์ SDS ที่แนบมาและตอบกลับเป็น JSON ตามโครงสร้างนี้เท่านั้น ห้ามเปลี่ยนชื่อ key:
{
  "sor_or_1": {
    "section_1": "แปลสรุปข้อ 1 เป็นภาษาไทยเชิงเทคนิค (คงชื่อสาร/CAS ภาษาอังกฤษ)",
    "section_2": "...",
    "section_3": "...",
    "section_4": "...",
    "section_5": "...",
    "section_6": "...",
    "section_7": "...",
    "section_8": "...",
    "section_9": "...",
    "section_10": "...",
    "section_11": "...",
    "section_12": "...",
    "section_13": "...",
    "section_14": "...",
    "section_15": "...",
    "section_16": "..."
  },
  "ghs_codes": ["GHS02", "GHS07"],
  "ppe": ["Safety Glasses/Goggles", "Gloves"],
  "flash_point_c": null,
  "nfpa": { "health": null, "flammability": null, "instability": null, "special": null },
  "emergency": {
    "eye": "ปฐมพยาบาลเมื่อเข้าตา (ไทย)",
    "skin": "ปฐมพยาบาลเมื่อถูกผิวหนัง (ไทย)",
    "ingestion": "ปฐมพยาบาลเมื่อกลืนกิน (ไทย)",
    "inhalation": "ปฐมพยาบาลเมื่อสูดดม (ไทย)",
    "warning": "คำเตือน/การจัดเก็บ (ไทย)",
    "fire": "การดับเพลิง (ไทย)",
    "spill": "การจัดการเมื่อหกรั่วไหล (ไทย)"
  }
}
กฎเหล็ก:
- ppe ให้เลือกเฉพาะจาก 4 คำนี้เท่านั้น: "Safety Glasses/Goggles", "Face Shield", "Gloves", "Respirator/Mask"
- nfpa (health, flammability, instability, special): ดึงมาเฉพาะกรณีมีระบุตัวเลข NFPA 704 ในเอกสาร SDS อย่างชัดเจนเท่านั้น ห้ามเดาหรือแปลงจาก GHS หากไม่มีให้ใส่ null`;

    const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inline_data: { mime_type: 'application/pdf', data: pdfBase64 } }
          ]
        }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
      })
    });

    if (!res.ok) {
      const errTxt = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${errTxt.slice(0, 180)}`);
    }

    const result: any = await res.json();
    const rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);
    const sor1 = parsed.sor_or_1 || parsed;

    return {
      ...emptyFallback,
      ...parsed,
      sor_or_1: { ...emptyFallback.sor_or_1, ...sor1 },
      ghs_codes: Array.isArray(parsed.ghs_codes) ? parsed.ghs_codes : [],
      ppe: Array.isArray(parsed.ppe) ? parsed.ppe : [],
      emergency: { ...emptyFallback.emergency, ...(parsed.emergency || {}) },
      nfpa: { ...emptyFallback.nfpa, ...(parsed.nfpa || {}) },
      ai_warning: null
    };
  } catch (err: any) {
    return {
      ...emptyFallback,
      ai_warning: `ไม่สามารถสกัดข้อมูลอัตโนมัติจาก SDS ได้ (${err.message})`
    };
  }
}

// --- 4. Helper: ระบบเข้ารหัสรหัสผ่าน & JWT รองรับภาษาไทย (UTF-8) ---
async function hashPassword(password: string, saltHex: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(saltHex), iterations: 100000, hash: 'SHA-256' },
    key,
    256
  );
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function utf8ToBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach(b => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlToUtf8(b64url: string): string {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(b64url.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function signJwt(payload: object, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const b64 = (obj: object) => utf8ToBase64Url(JSON.stringify(obj));
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ ...payload, exp: Date.now() + 7 * 86400000 })}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(unsigned));
  let sigBin = '';
  new Uint8Array(sig).forEach(b => (sigBin += String.fromCharCode(b)));
  const sigStr = btoa(sigBin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${unsigned}.${sigStr}`;
}

async function verifyJwt(req: Request, secret: string): Promise<any | null> {
  const auth = req.headers.get('Authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  const [h, p, s] = auth.slice(7).split('.');
  if (!h || !p || !s) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const sigBytes = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad), c => c.charCodeAt(0));
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, enc.encode(`${h}.${p}`));
  if (!valid) return null;
  const payload = JSON.parse(base64UrlToUtf8(p));
  return payload.exp > Date.now() ? payload : null;
}

// --- 5. Main Worker Router ---
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const corsHeaders = {
      'Access-Control-Allow-Origin': env.FRONTEND_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    const url = new URL(req.url);
    const path = url.pathname;

    try {
      // [GET] / — เช็กสถานะ API
      if (path === '/' && req.method === 'GET') {
        return json({ ok: true, service: 'chem-register-api', status: 'running' });
      }

      // [POST] /api/auth/login — ล็อกอินด้วย Username / Password
      if (path === '/api/auth/login' && req.method === 'POST') {
        const { username, password }: any = await req.json();
        const user: any = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
        if (!user || (await hashPassword(password, user.salt)) !== user.password_hash) {
          return json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }, 401);
        }
        const role = user.is_store ? 'store' : user.role; // ผู้ใช้ฝ่าย Store (is_store=1) ใช้ role = 'store'
        const token = await signJwt(
          { id: user.id, role, name: user.full_name, email: user.email, dept: user.department },
          env.JWT_SECRET
        );
        return json({ token, user: { id: user.id, name: user.full_name, role, department: user.department } });
      }

      // [POST] /api/auth/bootstrap — สร้างบัญชีเริ่มต้น 2 บัญชี (Safety + Requester) เมื่อระบบยังว่าง
      if (path === '/api/auth/bootstrap' && req.method === 'POST') {
        const countRow: any = await env.DB.prepare('SELECT COUNT(*) as cnt FROM users').first();
        if (countRow && countRow.cnt > 0) {
          return json({ error: 'ระบบมีบัญชีผู้ใช้งานอยู่แล้ว' }, 403);
        }
        const { safety_email, requester_email }: any = await req.json();
        const salt1 = crypto.randomUUID();
        const salt2 = crypto.randomUUID();
        const hash1 = await hashPassword('safety1234', salt1);
        const hash2 = await hashPassword('req1234', salt2);

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO users (username, password_hash, salt, full_name, email, department, role)
             VALUES ('safety', ?, ?, 'เจ้าหน้าที่ความปลอดภัย (EHS)', ?, 'S&Q Safety', 'safety')`
          ).bind(hash1, salt1, safety_email || 'safety@example.com'),
          env.DB.prepare(
            `INSERT INTO users (username, password_hash, salt, full_name, email, department, role)
             VALUES ('requester', ?, ?, 'ผู้ขอใช้งานทั่วไป', ?, 'RST', 'requester')`
          ).bind(hash2, salt2, requester_email || 'requester@example.com')
        ]);
        return json({ ok: true, message: 'สร้างบัญชี safety (รหัส: safety1234) และ requester (รหัส: req1234) สำเร็จ' });
      }

      // ตรวจสอบสิทธิ์ทุก Endpoint ถัดจากนี้
      const user = await verifyJwt(req, env.JWT_SECRET);
      if (!user) return json({ error: 'Unauthorized' }, 401);
      // ใช้ข้อมูลล่าสุดจากฐานข้อมูลเสมอ: ผู้ใช้ที่ถูกลบจะใช้งานต่อไม่ได้ และการแก้สิทธิ์/แผนกมีผลทันที (ไม่ต้องรอ token หมดอายุ)
      {
        const u: any = await env.DB.prepare('SELECT id, full_name, email, department, role, is_store FROM users WHERE id = ?').bind(user.id).first();
        if (!u) return json({ error: 'Unauthorized' }, 401);
        user.role = u.is_store ? 'store' : u.role;
        user.dept = u.department; user.name = u.full_name; user.email = u.email;
      }

      // ===== จัดการผู้ใช้ (เฉพาะ Safety = Admin) =====
      if (path === '/api/admin/users') {
        if (user.role !== 'safety') return json({ error: 'Forbidden' }, 403);
        const typeOf = (u: any) => (u.role === 'safety' ? 'safety' : u.is_store ? 'store' : 'requester');
        const readFields = (b: any) => {
          const userType = ['safety', 'store', 'requester'].includes(b.user_type) ? b.user_type : '';
          return {
            username: String(b.username || '').trim(),
            password: String(b.password || ''),
            full_name: String(b.full_name || '').trim(),
            email: String(b.email || '').trim(),
            department: normDept(b.department),
            userType
          };
        };
        const validate = (f: ReturnType<typeof readFields>, isCreate: boolean): string | null => {
          if (isCreate || f.username) {
            if (!/^[A-Za-z0-9._-]{3,30}$/.test(f.username)) return 'Username ต้องเป็นตัวอักษรอังกฤษ/ตัวเลข/._- ยาว 3–30 ตัว';
          }
          if (isCreate && f.password.length < 6) return 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัวอักษร';
          if (!isCreate && f.password && f.password.length < 6) return 'รหัสผ่านต้องยาวอย่างน้อย 6 ตัวอักษร';
          if (!f.full_name) return 'กรุณากรอกชื่อ-นามสกุล';
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) return 'อีเมลไม่ถูกต้อง';
          if (!f.userType) return 'กรุณาเลือกประเภทผู้ใช้';
          if (!f.department) return 'กรุณากรอกรหัสแผนก';
          return null;
        };
        const activeSafetyCount = async (excludeId: number) =>
          Number(((await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'safety' AND id != ?").bind(excludeId).first()) as any)?.n || 0);

        if (req.method === 'GET') {
          const { results } = await env.DB.prepare(
            'SELECT id, username, full_name, email, department, role, is_store, created_at FROM users ORDER BY role DESC, department ASC, username ASC'
          ).all();
          return json({ users: (results as any[]).map(u => ({ ...u, user_type: typeOf(u) })) });
        }

        if (req.method === 'POST') {
          const f = readFields(await req.json());
          const err = validate(f, true);
          if (err) return json({ error: err }, 400);
          const dup = await env.DB.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').bind(f.username).first();
          if (dup) return json({ error: 'Username นี้ถูกใช้แล้ว' }, 409);
          const salt = crypto.randomUUID();
          const hash = await hashPassword(f.password, salt);
          await env.DB.prepare(
            'INSERT INTO users (username, password_hash, salt, full_name, email, department, role, is_store) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(f.username, hash, salt, f.full_name, f.email, f.department, f.userType === 'safety' ? 'safety' : 'requester', f.userType === 'store' ? 1 : 0).run();
          return json({ ok: true });
        }

        if (req.method === 'PUT') {
          const b: any = await req.json();
          const id = Number(b.id);
          const target: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
          if (!target) return json({ error: 'ไม่พบผู้ใช้' }, 404);
          const f = readFields(b);
          const err = validate(f, false);
          if (err) return json({ error: err }, 400);
          const dup = await env.DB.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id != ?').bind(f.username, id).first();
          if (dup) return json({ error: 'Username นี้ถูกใช้แล้ว' }, 409);
          if (target.role === 'safety' && f.userType !== 'safety' && (await activeSafetyCount(id)) === 0) {
            return json({ error: 'ต้องมีผู้ใช้ Safety (Admin) อย่างน้อย 1 คน' }, 400);
          }
          if (target.id === user.id && f.userType !== 'safety') return json({ error: 'ไม่สามารถเปลี่ยนสิทธิ์ของบัญชีที่กำลังใช้งานอยู่ได้' }, 400);
          const role = f.userType === 'safety' ? 'safety' : 'requester';
          const isStore = f.userType === 'store' ? 1 : 0;
          if (f.password) {
            const salt = crypto.randomUUID();
            const hash = await hashPassword(f.password, salt);
            await env.DB.prepare('UPDATE users SET username=?, password_hash=?, salt=?, full_name=?, email=?, department=?, role=?, is_store=? WHERE id=?')
              .bind(f.username, hash, salt, f.full_name, f.email, f.department, role, isStore, id).run();
          } else {
            await env.DB.prepare('UPDATE users SET username=?, full_name=?, email=?, department=?, role=?, is_store=? WHERE id=?')
              .bind(f.username, f.full_name, f.email, f.department, role, isStore, id).run();
          }
          return json({ ok: true });
        }

        if (req.method === 'DELETE') {
          const id = Number(url.searchParams.get('id'));
          const target: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
          if (!target) return json({ error: 'ไม่พบผู้ใช้' }, 404);
          if (target.id === user.id) return json({ error: 'ไม่สามารถลบบัญชีที่กำลังใช้งานอยู่ได้' }, 400);
          if (target.role === 'safety' && (await activeSafetyCount(id)) === 0) return json({ error: 'ต้องมีผู้ใช้ Safety (Admin) อย่างน้อย 1 คน' }, 400);
          await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
          return json({ ok: true });
        }
        return json({ error: 'Method Not Allowed' }, 405);
      }

      // [GET] /api/requests — ดึงรายการคำขอ (Safety เห็นทั้งหมด / Requester เห็นทั้งแผนกของตัวเอง)
      if (path === '/api/requests' && req.method === 'GET') {
        const cols = `r.*, c.chemical_name, c.item_name, c.item_number, c.sds_file_url, c.sor_or_1_doc_url, c.nfpa_pdf_url`;
        const from = `FROM requests r JOIN chemicals c ON r.chemical_id = c.id`;
        // Safety เห็นทั้งหมด / Store เห็นคำขอสารเคมีเดิมของทุกแผนก / ผู้ขอเห็นทั้งแผนกของตัวเอง
        const sql = user.role === 'safety'
          ? `SELECT ${cols} ${from} ORDER BY r.created_at DESC`
          : user.role === 'store'
            ? `SELECT ${cols} ${from} WHERE r.request_type IN ('EXISTING_INCREASE', 'EXISTING_AREA') ORDER BY r.created_at DESC`
            : `SELECT ${cols} ${from} WHERE UPPER(TRIM(r.department)) = ? ORDER BY r.created_at DESC`;
        const stmt = user.role === 'safety' || user.role === 'store' ? env.DB.prepare(sql) : env.DB.prepare(sql).bind(normDept(user.dept));
        const { results } = await stmt.all();
        return json({ requests: results });
      }

      // [GET] /api/requests/:id — ดึงรายละเอียดคำขอ + ข้อมูล สอ.1 ทั้ง 16 ข้อ + NFPA
      if (path.startsWith('/api/requests/') && req.method === 'GET') {
        const reqId = decodeURIComponent(path.replace('/api/requests/', ''));
        const row: any = await env.DB.prepare(`
          SELECT r.*, c.chemical_name, c.item_name, c.item_number, c.bem_sds_no, c.flash_point_c,
                 c.storage_class, c.sds_file_url, c.photo_file_url, c.extra_doc_url,
                 c.sor_or_1_doc_url, c.nfpa_pdf_url, c.sor_or_1_json, c.ghs_codes_json,
                 c.ppe_json, c.emergency_json, c.nfpa_health, c.nfpa_flammability,
                 c.nfpa_instability, c.nfpa_special,
                 c.pg, c.dangerous, c.category_confirmed, c.locations_json, c.max_order AS chem_max_order
          FROM requests r JOIN chemicals c ON r.chemical_id = c.id WHERE r.id = ?
        `).bind(reqId).first();
        if (!row) return json({ error: 'ไม่พบคำขอนี้' }, 404);
        const storeCanView = user.role === 'store' && isExistingFlow(row.request_type);
        if (user.role !== 'safety' && !storeCanView && !sameDept(row.department, user.dept)) return json({ error: 'Forbidden' }, 403);
        return json({ request: row });
      }

      // [GET] /api/chemicals — ดึงทะเบียนสารเคมีที่ขึ้นทะเบียนแล้ว (สำหรับสั่งซื้อสารเดิม)
      if (path === '/api/chemicals' && req.method === 'GET') {
        const base = `SELECT id, chemical_name, category, item_name, item_number, bem_sds_no, container_size, max_order, unit,
                             sds_file_url, nfpa_pdf_url, pg, dangerous, category_confirmed, locations_json
                      FROM chemicals WHERE status = 'REGISTERED'`;
        // ผู้ขอเห็นเฉพาะสารเคมีที่แผนกตัวเองรับผิดชอบ (PG) / Safety และ Store เห็นทั้งหมด
        const { results } = user.role === 'requester'
          ? await env.DB.prepare(`${base} AND UPPER(TRIM(pg)) = ? ORDER BY item_number ASC`).bind(normDept(user.dept)).all()
          : await env.DB.prepare(`${base} ORDER BY item_number ASC`).all();
        return json({ chemicals: results });
      }

      // [POST] /api/safety/extract-sds — ให้ AI อ่านไฟล์ SDS ลงฟอร์ม สอ.1 & NFPA ได้ทันที
      if (path === '/api/safety/extract-sds' && req.method === 'POST') {
        if (user.role !== 'safety') return json({ error: 'Forbidden' }, 403);
        const body: any = await req.json();
        let sdsBase64: string | null = body.sds_base64 || null;
        if (!sdsBase64) {
          // ไม่ได้แนบไฟล์: ดึง SDS ของคำขอนี้จาก Google Drive มาให้ AI อ่าน
          let sdsUrl: string | null = body.sds_file_url || null;
          if (body.request_id) {
            const row: any = await env.DB.prepare(
              'SELECT c.sds_file_url FROM requests r JOIN chemicals c ON r.chemical_id = c.id WHERE r.id = ?'
            ).bind(body.request_id).first();
            sdsUrl = row?.sds_file_url || sdsUrl;
          }
          const fileId = String(sdsUrl || '').match(/\/d\/([A-Za-z0-9_-]+)/)?.[1];
          if (!fileId) return json({ error: 'ไม่พบไฟล์ SDS ในคำขอนี้ กรุณาแนบไฟล์ SDS (.pdf)' }, 400);
          const file = await callAppsScript(env, 'GET_FILE_BASE64', { fileId });
          sdsBase64 = file.fileBase64;
        }
        const aiData = await extractSdsWithGemini(env, sdsBase64 as string);
        return json(aiData);
      }

      // [POST] /api/requests/new — ช่วงที่ 1: ผู้ขอยื่นสารเคมีใหม่ + อัปโหลด SDS + AI สกัดข้อมูล
      if (path === '/api/requests/new' && req.method === 'POST') {
        const body: any = await req.json();
        const requestId = newRequestId('REQ', user.dept);

        const driveRes = await callAppsScript(env, 'INIT_CHEMICAL_FOLDER', {
          folderName: `${requestId}_${body.chemical_name}`,
          sdsBase64: body.sds_base64,
          sdsFileName: body.sds_filename || 'SDS.pdf',
          photoBase64: body.photo_base64 || null,
          extraDocBase64: body.extra_doc_base64 || null
        });

        // ยังไม่ให้ AI อ่าน SDS ตอนยื่นคำขอ: Safety กดให้ AI อ่านภายหลังในขั้นตอนทำ สอ.1
        const aiData = emptyAiData();
        const threshold = evaluateStorageThreshold(body.category, Number(body.container_size), Number(body.max_order));

        const chemInsert = await env.DB.prepare(`
          INSERT INTO chemicals (
            chemical_name, category, container_size, max_order, unit, flash_point_c,
            drive_folder_id, sds_file_url, photo_file_url, extra_doc_url,
            sor_or_1_json, ghs_codes_json, ppe_json, emergency_json,
            nfpa_health, nfpa_flammability, nfpa_instability, nfpa_special, pg
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          body.chemical_name, body.category, body.container_size, body.max_order, body.unit, aiData.flash_point_c,
          driveRes.folderId, driveRes.sdsViewUrl, driveRes.photoUrl, driveRes.extraDocUrl,
          JSON.stringify(aiData.sor_or_1), JSON.stringify(aiData.ghs_codes), JSON.stringify(aiData.ppe), JSON.stringify(aiData.emergency),
          aiData.nfpa.health, aiData.nfpa.flammability, aiData.nfpa.instability, aiData.nfpa.special,
          normDept(user.dept) // PG = แผนกที่ยื่นขอ (ใช้กรองรายการสารเคมีที่แผนกรับผิดชอบ)
        ).run();

        await env.DB.prepare(`
          INSERT INTO requests (
            id, request_type, chemical_id, requester_id, requester_name, requester_email,
            department, purpose, category, container_size, max_order, unit,
            total_quantity, exceeds_threshold, threshold_warning, status
          ) VALUES (?, 'NEW', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_SAFETY_STAGE1')
        `).bind(
          requestId, chemInsert.meta.last_row_id, user.id, user.name, user.email,
          user.dept, body.purpose, body.category, body.container_size, body.max_order, body.unit,
          threshold.totalQty, threshold.exceeds, threshold.warning
        ).run();

        const emailWarning = await safeEmail(env, {
          decision: 'NEW_REQUEST',
          requestId,
          requesterName: user.name,
          purpose: body.purpose,
          quantityText: `${body.max_order} x ${body.container_size} ${body.unit}`,
          reviewNote: '',
          chemicalName: body.chemical_name,
          department: user.dept
        });

        return json({ requestId, threshold, email_warning: emailWarning });
      }

      // [PUT] /api/safety/requests/stage1 — Safety พิจารณาคำขอ
      //   สารใหม่ (NEW):
      //     PENDING_SAFETY_STAGE1 (ตรวจครั้งแรก) : GENERAL + APPROVE -> APPROVED_WAITING_MAXIMO
      //                                            อันตราย + RETURN (ติ๊กเอกสาร + remark) -> REQUEST_DOCUMENTS
      //     PENDING_SAFETY_REVIEW (ตรวจเอกสารที่แผนกส่งกลับ) : SEND_BEM (เอกสารครบ) -> PENDING_BEM_APPROVAL
      //                                            RETURN (เอกสารไม่ครบ) -> REQUEST_DOCUMENTS
      //     PENDING_BEM_APPROVAL (รอ BEM)        : APPROVE (BEM อนุมัติแล้ว) -> APPROVED_WAITING_MAXIMO
      //     ทุกสถานะข้างต้น + REJECT -> REJECTED
      //   สารเดิม (EXISTING_*): APPROVE -> COMPLETED / REVISION / REJECT (เหมือนเดิม)
      if (path === '/api/safety/requests/stage1' && req.method === 'PUT') {
        if (user.role !== 'safety') return json({ error: 'Forbidden' }, 403);
        const body: any = await req.json();
        const reqRow: any = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(body.request_id).first();
        if (!reqRow) return json({ error: 'ไม่พบคำขอ' }, 404);

        const isExisting = isExistingFlow(reqRow.request_type);
        // สารเคมีใหม่ + สารเดิม (ขอเพิ่มปริมาณ/พื้นที่) ใช้ขั้นตอน BEM เดียวกัน; มีเฉพาะ EXISTING_QUOTA ที่ยังใช้ขั้นตอนเดิม
        const isNew = reqRow.request_type === 'NEW' || isExisting;
        const validCategories = ['GENERAL', 'HAZARDOUS_CHEMICAL', 'HAZARDOUS_SUBSTANCE', 'FLAMMABLE'];
        const category: ChemCategory = reqRow.request_type === 'NEW' ? body.category : (isExisting && validCategories.includes(body.category) ? body.category : reqRow.category);
        if (!validCategories.includes(category)) return json({ error: 'ประเภทสารเคมีไม่ถูกต้อง' }, 400);
        const isGeneral = category === 'GENERAL' && !isExisting; // สารเดิมต้องผ่าน BEM ทุกครั้ง ไม่มีทางลัด General

        const allowedStatuses = isExisting
          ? ['PENDING_SAFETY_REVIEW', 'PENDING_BEM_APPROVAL']
          : isNew ? ['PENDING_SAFETY_STAGE1', 'PENDING_SAFETY_REVIEW', 'PENDING_BEM_APPROVAL'] : ['PENDING_SAFETY_STAGE1'];
        if (!allowedStatuses.includes(reqRow.status)) {
          return json({ error: `คำขอนี้อยู่ในสถานะ ${reqRow.status} ไม่สามารถพิจารณาได้ในขั้นตอนนี้` }, 409);
        }

        const decision: string = body.decision;
        const note: string = (body.review_note || '').trim();
        let requestedDocs: string[] = [];
        let nextStatus: string;

        if (isNew) {
          if (decision === 'APPROVE') {
            if (reqRow.status === 'PENDING_SAFETY_REVIEW') {
              return json({ error: 'ต้องกด "รอ BEM อนุมัติ" ก่อน แล้วจึงกด Approve เมื่อ BEM อนุมัติแล้ว' }, 400);
            }
            if (reqRow.status === 'PENDING_SAFETY_STAGE1' && !isGeneral) {
              return json({ error: 'สารเคมีอันตรายต้องขอเอกสารจากแผนก ตรวจเอกสาร และรออนุมัติจาก BEM ก่อน จึงจะ Approve ได้' }, 400);
            }
            nextStatus = isExisting ? 'WAITING_SAFETY_NFPA' : 'APPROVED_WAITING_MAXIMO'; // สารเดิม: ไม่ต้อง register Maximo ไปทำป้าย NFPA เลย
          } else if (decision === 'SEND_BEM') {
            if (reqRow.status !== 'PENDING_SAFETY_REVIEW') return json({ error: 'ส่ง BEM ได้เฉพาะคำขอที่แผนกส่งเอกสารกลับมาแล้ว' }, 409);
            if (isGeneral) return json({ error: 'สารเคมีทั่วไปไม่ต้องผ่าน BEM' }, 400);
            if (isExisting) {
              const subKeys = parseJson<any[]>(reqRow.submitted_docs_json, []).map((d: any) => d.key);
              const needPha = evaluateStorageThreshold(category, reqRow.container_size, reqRow.max_order).exceeds === 1 || reqRow.needs_pha === 1;
              if (needPha && !subKeys.includes('pha')) {
                return json({ error: 'ปริมาณเกินเกณฑ์ BEM ต้องมีเอกสาร PHA ก่อนส่ง BEM — กรุณากด "ขอเอกสารเพิ่มจากแผนก" แล้วเลือก PHA' }, 400);
              }
              if (!subKeys.includes('bem_form')) {
                return json({ error: 'ยังไม่มีแบบฟอร์ม BEM จากแผนก กรุณากด "ขอเอกสารเพิ่มจากแผนก"' }, 400);
              }
            }
            nextStatus = 'PENDING_BEM_APPROVAL';
          } else if (decision === 'RETURN') {
            if (isGeneral) return json({ error: 'สารเคมีทั่วไปไม่ต้องขอเอกสารเพิ่ม กรุณากด Approve' }, 400);
            if (isExisting && reqRow.status === 'PENDING_SAFETY_STAGE1') return json({ error: 'สถานะไม่ถูกต้อง' }, 409);
            requestedDocs = (Array.isArray(body.requested_docs) ? body.requested_docs : [])
              .filter((k: string) => k in DOC_LABELS);
            requestedDocs = [...new Set(requestedDocs)];
            if (!requestedDocs.length) return json({ error: 'กรุณาเลือกเอกสารที่ต้องการจากแผนกอย่างน้อย 1 รายการ' }, 400);
            nextStatus = 'REQUEST_DOCUMENTS';
          } else if (decision === 'REJECT') {
            // สารเคมีใหม่/สารเดิมไม่อนุญาตให้ Reject (ปิดจบแล้วกู้คืนไม่ได้) — ให้ใช้ "ขอเอกสารเพิ่มจากแผนก" แทน
            return json({ error: 'สารเคมีใหม่ไม่มีการ Reject กรุณาใช้ "ขอเอกสารเพิ่มจากแผนก" แทน' }, 400);
          } else {
            return json({ error: 'decision ไม่ถูกต้อง' }, 400);
          }
        } else {
          if (decision === 'APPROVE') nextStatus = 'COMPLETED';
          else if (decision === 'REVISION') nextStatus = 'REVISION_REQUIRED';
          else if (decision === 'REJECT') nextStatus = 'REJECTED';
          else return json({ error: 'decision ไม่ถูกต้อง' }, 400);
          if (decision !== 'APPROVE' && !note) return json({ error: 'กรุณาระบุหมายเหตุ / เหตุผล' }, 400);
        }

        const threshold = evaluateStorageThreshold(category, reqRow.container_size, reqRow.max_order);

        // อัปโหลด สอ.1 (.docx) เข้า Drive เมื่อ Safety กด Approve หลัง BEM อนุมัติ
        let sorOr1Url = null;
        if (isNew && decision === 'APPROVE' && !isGeneral && body.sor_or_1_docx_base64) {
          const chem: any = await env.DB.prepare('SELECT drive_folder_id, chemical_name FROM chemicals WHERE id = ?').bind(reqRow.chemical_id).first();
          const saved = await callAppsScript(env, 'SAVE_GENERATED_DOC', {
            folderId: chem.drive_folder_id,
            fileName: `Sor.Or.1_${safeFileName(chem.chemical_name)}.docx`,
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            fileBase64: body.sor_or_1_docx_base64
          });
          sorOr1Url = saved.fileUrl;
        }

        if (isNew) {
          // ขั้นตอนตรวจสอบครั้งแรก (ยังไม่ได้ทำ สอ.1) ไม่เขียนทับข้อมูล สอ.1 / NFPA ที่ AI สกัดไว้
          if (isExisting) {
            // สารเดิม: Safety ยืนยันประเภท (ครั้งแรกที่ยืนยัน category_confirmed = 1) และบันทึกข้อมูล GHS/NFPA ถ้าส่งมา
            await env.DB.prepare(`
              UPDATE chemicals SET category = ?, category_confirmed = 1, bem_sds_no = COALESCE(?, bem_sds_no),
                ghs_codes_json = COALESCE(?, ghs_codes_json),
                nfpa_health = COALESCE(?, nfpa_health), nfpa_flammability = COALESCE(?, nfpa_flammability),
                nfpa_instability = COALESCE(?, nfpa_instability), nfpa_special = COALESCE(?, nfpa_special),
                updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).bind(
              category, body.bem_sds_no || null,
              Array.isArray(body.ghs_codes) ? JSON.stringify(body.ghs_codes) : null,
              body.nfpa?.health ?? null, body.nfpa?.flammability ?? null, body.nfpa?.instability ?? null, body.nfpa?.special ?? null,
              reqRow.chemical_id
            ).run();
          } else if ((reqRow.status === 'PENDING_BEM_APPROVAL' || reqRow.status === 'PENDING_SAFETY_REVIEW') && body.sor_or_1) {
            await env.DB.prepare(`
              UPDATE chemicals SET
                category = ?, bem_sds_no = ?, sor_or_1_json = ?, ghs_codes_json = ?,
                nfpa_health = ?, nfpa_flammability = ?, nfpa_instability = ?, nfpa_special = ?,
                sor_or_1_doc_url = COALESCE(?, sor_or_1_doc_url), updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).bind(
              category, body.bem_sds_no || null, JSON.stringify(body.sor_or_1), JSON.stringify(body.ghs_codes || []),
              body.nfpa?.health ?? null, body.nfpa?.flammability ?? null, body.nfpa?.instability ?? null, body.nfpa?.special ?? null,
              sorOr1Url, reqRow.chemical_id
            ).run();
          } else {
            await env.DB.prepare('UPDATE chemicals SET category = ?, bem_sds_no = COALESCE(?, bem_sds_no), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .bind(category, body.bem_sds_no || null, reqRow.chemical_id).run();
          }
        }

        // สารเดิม: BEM อนุมัติ + Safety Approve แล้ว = แผนกสั่งซื้อได้ -> ปรับทะเบียนสารเคมีทันที
        if (isExisting && decision === 'APPROVE') {
          const c: any = await env.DB.prepare('SELECT locations_json FROM chemicals WHERE id = ?').bind(reqRow.chemical_id).first();
          // ต้องทำป้าย NFPA ใหม่ทุกครั้ง: ล้างลิงก์ไฟล์เดิม เพื่อให้ต้องบันทึกไฟล์ที่เซ็นต์แล้วฉบับใหม่ก่อนปิดงาน
          await env.DB.prepare('UPDATE chemicals SET nfpa_pdf_url = NULL WHERE id = ?').bind(reqRow.chemical_id).run();
          const locs: string[] = parseJson<string[]>(c?.locations_json, []);
          if (reqRow.location && !locs.includes(reqRow.location)) locs.push(reqRow.location);
          if (reqRow.request_type === 'EXISTING_INCREASE') {
            await env.DB.prepare(`UPDATE chemicals SET max_order = ?, container_size = CASE WHEN ? > 0 THEN ? ELSE container_size END,
                                  locations_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
              .bind(reqRow.max_order, reqRow.container_size, reqRow.container_size, JSON.stringify(locs), reqRow.chemical_id).run();
          } else {
            await env.DB.prepare('UPDATE chemicals SET locations_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .bind(JSON.stringify(locs), reqRow.chemical_id).run();
          }
        }

        await env.DB.prepare(`
          UPDATE requests SET
            category = ?, exceeds_threshold = ?, threshold_warning = ?,
            status = ?, review_note = ?, requested_docs_json = ?,
            approved_by = ?, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).bind(
          category, threshold.exceeds, threshold.warning, nextStatus, note || null,
          decision === 'RETURN' ? JSON.stringify(requestedDocs) : (reqRow.requested_docs_json || '[]'),
          user.name, body.request_id
        ).run();

        const emailWarning = await safeEmail(env, {
          to: reqRow.requester_email,
          decision: decision === 'APPROVE' && isNew && reqRow.status === 'PENDING_BEM_APPROVAL' ? 'APPROVE_BEM' : decision,
          requestId: reqRow.id,
          requesterName: reqRow.requester_name,
          department: reqRow.department,
          chemicalName: await chemNameOf(env, reqRow.chemical_id),
          purpose: reqRow.purpose,
          quantityText: qtyTextOf(reqRow),
          reviewNote: note,
          requestedDocs: requestedDocs.map(k => DOC_LABELS[k]),
          isGeneral
        });

        return json({ ok: true, status: nextStatus, sorOr1Url, email_warning: emailWarning });
      }

      // [PUT] /api/requests/documents — แผนก (ผู้ขอ) กรอกข้อมูลเพิ่ม + แนบเอกสารที่ Safety ขอ แล้วส่งกลับ -> รอ Safety ตรวจสอบอีกครั้ง
      if (path === '/api/requests/documents' && req.method === 'PUT') {
        const body: any = await req.json();
        const reqRow: any = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(body.request_id).first();
        if (!reqRow) return json({ error: 'ไม่พบคำขอ' }, 404);
        if (!sameDept(reqRow.department, user.dept)) return json({ error: 'Forbidden' }, 403);
        if ((reqRow.request_type !== 'NEW' && !isExistingFlow(reqRow.request_type)) || reqRow.status !== 'REQUEST_DOCUMENTS') {
          return json({ error: 'คำขอนี้ไม่ได้อยู่ในสถานะรอแผนกส่งเอกสาร' }, 409);
        }

        const requestedDocs: string[] = parseJson<string[]>(reqRow.requested_docs_json, []);
        const files: any[] = Array.isArray(body.files) ? body.files : [];
        const byKey = new Map<string, any[]>();
        for (const f of files) {
          if (!f || !f.base64 || !(f.key in DOC_LABELS || f.key === EXTRA_DOC_KEY)) continue;
          byKey.set(f.key, [...(byKey.get(f.key) || []), f]);
        }
        const missing = requestedDocs.filter(k => !byKey.has(k));
        if (missing.length) {
          return json({ error: `ยังไม่ได้แนบเอกสาร: ${missing.map(k => DOC_LABELS[k]).join(' / ')}` }, 400);
        }
        const form = body.bem_form && typeof body.bem_form === 'object' ? body.bem_form : {};
        // รอบแรกบังคับกรอกข้อมูลฟอร์ม BEM; รอบถัดไป (เคยบันทึกไว้แล้ว) ไม่บังคับ
        const prevBem: any = parseJson(reqRow.bem_form_json, {});
        const hadBemData = !!(String(prevBem.position || '').trim() && String(prevBem.storage_area || '').trim());
        if (requestedDocs.includes('bem_form') && !hadBemData && (!String(form.position || '').trim() || !String(form.storage_area || '').trim())) {
          return json({ error: 'กรุณากรอกข้อมูลแบบฟอร์ม BEM ให้ครบ (อย่างน้อย ตำแหน่ง และ พื้นที่จัดเก็บ)' }, 400);
        }

        const chem: any = await env.DB.prepare('SELECT drive_folder_id FROM chemicals WHERE id = ?').bind(reqRow.chemical_id).first();
        const submitted: any[] = parseJson<any[]>(reqRow.submitted_docs_json, [])
          .filter((d: any) => !byKey.has(d.key) || d.key === EXTRA_DOC_KEY);
        const now = new Date().toISOString();
        for (const [key, list] of byKey) {
          for (const f of list) {
            const saved = await callAppsScript(env, 'SAVE_GENERATED_DOC', {
              folderId: chem.drive_folder_id,
              fileName: `${key}_${reqRow.id}_${safeFileName(f.name)}`,
              mimeType: f.mime || 'application/octet-stream',
              fileBase64: f.base64
            });
            submitted.push({
              key,
              label: DOC_LABELS[key] || 'เอกสารอื่นๆ',
              name: safeFileName(f.name),
              url: saved.fileUrl,
              uploaded_at: now
            });
          }
        }

        // สารเดิม: ส่งเอกสารครั้งแรกต้องผ่าน Store ยืนยันปริมาณคงเหลือก่อน แล้วจึงถึง Safety
        // เฉพาะขอเพิ่มปริมาณ (Max Order) ต้องผ่าน Store ยืนยันปริมาณคงเหลือ; ขอเพิ่มพื้นที่จัดเก็บส่งถึง Safety ได้เลย
        const toStore = reqRow.request_type === 'EXISTING_INCREASE' && !reqRow.store_confirmed_at;
        const nextStatus = toStore ? 'PENDING_STORE_CONFIRM' : 'PENDING_SAFETY_REVIEW';
        await env.DB.prepare(`
          UPDATE requests SET
            status = ?, submitted_docs_json = ?, bem_form_json = ?,
            bem_submitted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).bind(nextStatus, JSON.stringify(submitted), JSON.stringify(form), reqRow.id).run();

        const emailWarning = await safeEmail(env, {
          decision: toStore ? 'STORE_CONFIRM' : 'DOCS_SUBMITTED',
          to: reqRow.requester_email,
          requestId: reqRow.id,
          requesterName: reqRow.requester_name,
          department: reqRow.department,
          chemicalName: await chemNameOf(env, reqRow.chemical_id),
          purpose: reqRow.purpose,
          quantityText: qtyTextOf(reqRow),
          reviewNote: ''
        });

        return json({ ok: true, status: nextStatus, email_warning: emailWarning });
      }

      // [PUT] /api/store/requests/confirm — Store ยืนยันปริมาณคงเหลือ (สารเดิม) -> รอ Safety ตรวจเอกสาร
      if (path === '/api/store/requests/confirm' && req.method === 'PUT') {
        if (user.role !== 'store') return json({ error: 'Forbidden' }, 403);
        const body: any = await req.json();
        const reqRow: any = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(body.request_id).first();
        if (!reqRow) return json({ error: 'ไม่พบคำขอ' }, 404);
        if (!isExistingFlow(reqRow.request_type) || reqRow.status !== 'PENDING_STORE_CONFIRM') {
          return json({ error: 'คำขอนี้ไม่ได้อยู่ในสถานะรอ Store ยืนยันปริมาณคงเหลือ' }, 409);
        }
        const qty = Number(body.remaining_qty);
        if (body.remaining_qty === '' || body.remaining_qty === null || body.remaining_qty === undefined || !Number.isFinite(qty) || qty < 0) {
          return json({ error: 'กรุณากรอกปริมาณคงเหลือ (ตัวเลข ตั้งแต่ 0 ขึ้นไป)' }, 400);
        }
        await env.DB.prepare(`
          UPDATE requests SET status = 'PENDING_SAFETY_REVIEW', store_remaining_qty = ?, store_remaining_unit = ?, store_note = ?,
            store_confirmed_by = ?, store_confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).bind(qty, String(body.remaining_unit || reqRow.unit || '').slice(0, 20), String(body.note || '').trim().slice(0, 500) || null, user.name, reqRow.id).run();

        const emailWarning = await safeEmail(env, {
          decision: 'STORE_CONFIRMED',
          requestId: reqRow.id,
          requesterName: reqRow.requester_name,
          to: reqRow.requester_email,
          department: reqRow.department,
          chemicalName: await chemNameOf(env, reqRow.chemical_id),
          purpose: reqRow.purpose,
          quantityText: qtyTextOf(reqRow),
          reviewNote: ''
        });
        return json({ ok: true, status: 'PENDING_SAFETY_REVIEW', email_warning: emailWarning });
      }

      // [PUT] /api/requests/maximo — ช่วงที่ 2: ผู้ขอกลับมาอัปเดต Item Name & Item Number
      if (path === '/api/requests/maximo' && req.method === 'PUT') {
        const { request_id, item_name, item_number }: any = await req.json();
        const reqRow: any = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(request_id).first();
        if (!reqRow) return json({ error: 'ไม่พบคำขอ' }, 404);
        if (user.role !== 'safety' && !sameDept(reqRow.department, user.dept)) return json({ error: 'Forbidden' }, 403);
        if (reqRow.status !== 'APPROVED_WAITING_MAXIMO') return json({ error: 'คำขอนี้ไม่ได้อยู่ในสถานะรอเลข Maximo' }, 409);
        if (!String(item_name || '').trim() || !String(item_number || '').trim()) return json({ error: 'กรุณากรอก Item Name และ Item Number' }, 400);

        const chem: any = await env.DB.prepare('SELECT drive_folder_id FROM chemicals WHERE id = ?').bind(reqRow.chemical_id).first();

        await callAppsScript(env, 'RENAME_FOLDER_MAXIMO', {
          folderId: chem.drive_folder_id,
          newFolderName: `${item_number}_${item_name}`
        });

        await env.DB.prepare('UPDATE chemicals SET item_name = ?, item_number = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .bind(item_name, item_number, reqRow.chemical_id).run();

        await env.DB.prepare("UPDATE requests SET status = 'WAITING_SAFETY_NFPA', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .bind(request_id).run();

        return json({ ok: true, status: 'WAITING_SAFETY_NFPA' });
      }

      // [PUT] /api/safety/requests/nfpa-file — Safety แนบไฟล์ NFPA ที่ปริ๊นและเซ็นต์แล้ว บันทึกเข้า Drive (ยังไม่ปิดงาน)
      if (path === '/api/safety/requests/nfpa-file' && req.method === 'PUT') {
        if (user.role !== 'safety') return json({ error: 'Forbidden' }, 403);
        const body: any = await req.json();
        const reqRow: any = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(body.request_id).first();
        if (!reqRow) return json({ error: 'ไม่พบคำขอ' }, 404);
        if (reqRow.status !== 'WAITING_SAFETY_NFPA') return json({ error: 'คำขอนี้ไม่ได้อยู่ในสถานะรอทำป้าย NFPA' }, 409);
        if (!body.file_base64) return json({ error: 'ไม่พบไฟล์ที่แนบ' }, 400);
        const chem: any = await env.DB.prepare('SELECT * FROM chemicals WHERE id = ?').bind(reqRow.chemical_id).first();

        const saved = await callAppsScript(env, 'SAVE_GENERATED_DOC', {
          folderId: chem.drive_folder_id,
          fileName: `NFPA_${chem.item_number}_${safeFileName(chem.item_name || '')}_signed_${safeFileName(body.file_name || 'file')}`,
          mimeType: body.mime || 'application/octet-stream',
          fileBase64: body.file_base64
        });

        await env.DB.prepare('UPDATE chemicals SET nfpa_pdf_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .bind(saved.fileUrl, chem.id).run();

        return json({ ok: true, nfpaFileUrl: saved.fileUrl });
      }

      // [PUT] /api/safety/requests/stage2-nfpa — ปิดงาน: บันทึกข้อมูลป้าย NFPA และขึ้นทะเบียนสารเคมี (ต้องบันทึกไฟล์เข้า Drive ก่อน)
      if (path === '/api/safety/requests/stage2-nfpa' && req.method === 'PUT') {
        if (user.role !== 'safety') return json({ error: 'Forbidden' }, 403);
        const body: any = await req.json();
        const reqRow: any = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(body.request_id).first();
        if (!reqRow) return json({ error: 'ไม่พบคำขอ' }, 404);
        if (reqRow.status !== 'WAITING_SAFETY_NFPA') return json({ error: 'คำขอนี้ไม่ได้อยู่ในสถานะรอทำป้าย NFPA' }, 409);
        const chem: any = await env.DB.prepare('SELECT * FROM chemicals WHERE id = ?').bind(reqRow.chemical_id).first();
        if (!chem) return json({ error: 'ไม่พบสารเคมี' }, 404);
        if (!chem.nfpa_pdf_url) return json({ error: 'ยังไม่ได้บันทึกไฟล์ NFPA ที่เซ็นต์แล้วเข้า Drive กรุณาบันทึกไฟล์ก่อนปิดงาน' }, 409);
        const nfpa = body.nfpa || {};

        await env.DB.prepare(`
          UPDATE chemicals SET
            storage_class = ?, ghs_codes_json = ?, ppe_json = ?, emergency_json = ?,
            nfpa_health = ?, nfpa_flammability = ?, nfpa_instability = ?, nfpa_special = ?,
            status = 'REGISTERED', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).bind(
          body.storage_class ?? null, JSON.stringify(body.ghs_codes || []), JSON.stringify(body.ppe || []), JSON.stringify(body.emergency || {}),
          nfpa.health ?? null, nfpa.flammability ?? null, nfpa.instability ?? null, nfpa.special ?? null,
          chem.id
        ).run();

        await env.DB.prepare("UPDATE requests SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .bind(body.request_id).run();

        const emailWarning = await safeEmail(env, {
          to: reqRow.requester_email,
          decision: 'CLOSED',
          requestId: reqRow.id,
          requesterName: reqRow.requester_name,
          department: reqRow.department,
          chemicalName: chem.chemical_name,
          purpose: reqRow.purpose,
          quantityText: qtyTextOf(reqRow),
          itemName: chem.item_name,
          itemNumber: chem.item_number,
          nfpaUrl: chem.nfpa_pdf_url
        });

        return json({ ok: true, nfpaPdfUrl: chem.nfpa_pdf_url, email_warning: emailWarning });
      }

      // [POST] /api/requests/existing — สารเคมีเดิม: ขอเพิ่มปริมาณสูงสุด (INCREASE) / ขอเพิ่มพื้นที่จัดเก็บ (ADD_AREA)
      //   สร้างคำขอแล้วเข้าสถานะ REQUEST_DOCUMENTS ทันที (แผนกจัดทำ BEM form + เอกสารแนบ) -> Store ยืนยัน -> Safety -> BEM
      if (path === '/api/requests/existing' && req.method === 'POST') {
        if (user.role !== 'requester') return json({ error: 'Forbidden' }, 403);
        const body: any = await req.json();
        const chem: any = await env.DB.prepare("SELECT * FROM chemicals WHERE id = ? AND status = 'REGISTERED'").bind(body.chemical_id).first();
        if (!chem) return json({ error: 'ไม่พบสารเคมีในทะเบียน' }, 404);
        if (!sameDept(chem.pg, user.dept)) return json({ error: 'สารเคมีนี้ไม่ได้อยู่ในความรับผิดชอบของแผนกคุณ' }, 403);

        const changeType = body.change_type === 'ADD_AREA' ? 'ADD_AREA' : body.change_type === 'INCREASE' ? 'INCREASE' : '';
        if (!changeType) return json({ error: 'กรุณาเลือกประเภทคำขอ (ขอเพิ่มปริมาณ / ขอเพิ่มพื้นที่จัดเก็บ)' }, 400);
        const requestType = changeType === 'INCREASE' ? 'EXISTING_INCREASE' : 'EXISTING_AREA';

        const location = String(body.location || '').trim().toUpperCase();
        if (!STORAGE_LOCATIONS.includes(location)) return json({ error: `กรุณาเลือก Location จัดเก็บ (${STORAGE_LOCATIONS.join(' / ')})` }, 400);
        const purpose = String(body.purpose || '').trim();
        if (!purpose) return json({ error: 'กรุณาระบุวัตถุประสงค์' }, 400);

        const oldMax = Number(chem.max_order || 0);
        const containerSize = Number(body.container_size);
        if (!Number.isFinite(containerSize) || containerSize <= 0) return json({ error: 'กรุณากรอกขนาดบรรจุต่อหน่วย (ตัวเลขมากกว่า 0)' }, 400);
        let newMax = oldMax;
        if (changeType === 'INCREASE') {
          newMax = Number(body.new_max_order);
          if (!Number.isFinite(newMax) || newMax <= oldMax) return json({ error: `Max Order ใหม่ต้องมากกว่าค่าเดิม (${oldMax})` }, 400);
        } else {
          const locs = parseJson<string[]>(chem.locations_json, []);
          if (locs.includes(location)) return json({ error: `สารเคมีนี้มี Location ${location} อยู่แล้ว` }, 400);
          if (!(oldMax > 0)) return json({ error: 'สารเคมีนี้ยังไม่มี Max Level เดิม กรุณาใช้ "ขอเพิ่มปริมาณ" เพื่อระบุ Max Order' }, 400);
        }

        // SDS: ถ้าสารเคมียังไม่มีไฟล์ SDS ใน Drive ต้องแนบมา
        const hasSds = !!chem.sds_file_url;
        if (!hasSds && !body.sds_base64) return json({ error: 'สารเคมีนี้ยังไม่มีไฟล์ SDS ในระบบ กรุณาแนบไฟล์ SDS' }, 400);

        const requestId = newRequestId('ORD', user.dept);
        if (body.sds_base64) {
          if (!chem.drive_folder_id) {
            const driveRes = await callAppsScript(env, 'INIT_CHEMICAL_FOLDER', {
              folderName: `${chem.item_number || requestId}_${chem.item_name || chem.chemical_name}`,
              sdsBase64: body.sds_base64,
              sdsFileName: body.sds_filename || 'SDS.pdf'
            });
            await env.DB.prepare('UPDATE chemicals SET drive_folder_id = ?, sds_file_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .bind(driveRes.folderId, driveRes.sdsViewUrl, chem.id).run();
          } else {
            const saved = await callAppsScript(env, 'SAVE_GENERATED_DOC', {
              folderId: chem.drive_folder_id,
              fileName: `SDS_${requestId}_${safeFileName(body.sds_filename || 'SDS.pdf')}`,
              mimeType: 'application/pdf',
              fileBase64: body.sds_base64
            });
            if (!chem.sds_file_url) {
              await env.DB.prepare('UPDATE chemicals SET sds_file_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').bind(saved.fileUrl, chem.id).run();
            }
          }
        } else if (!chem.drive_folder_id) {
          return json({ error: 'สารเคมีนี้ยังไม่มีโฟลเดอร์ใน Drive กรุณาแนบไฟล์ SDS' }, 400);
        }

        // เกินเกณฑ์ BEM -> บังคับ PHA (ใช้ประเภทปัจจุบัน; Safety จะยืนยันประเภทจริงอีกครั้งภายหลัง)
        const threshold = evaluateStorageThreshold(chem.category, containerSize, newMax);
        const needsPha = threshold.exceeds === 1 || body.needs_pha ? 1 : 0;
        const hasEmergency = body.has_emergency_plan ? 1 : 0;
        const requestedDocs = ['bem_form', ...(needsPha ? ['pha'] : []), ...(hasEmergency ? ['emergency_plan'] : [])];

        await env.DB.prepare(`
          INSERT INTO requests (
            id, request_type, chemical_id, requester_id, requester_name, requester_email,
            department, purpose, category, container_size, max_order, unit,
            total_quantity, exceeds_threshold, threshold_warning, status, requested_docs_json,
            old_max_order, location, needs_pha, has_emergency_plan
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'REQUEST_DOCUMENTS', ?, ?, ?, ?, ?)
        `).bind(
          requestId, requestType, chem.id, user.id, user.name, user.email,
          user.dept, purpose, chem.category, containerSize, newMax, chem.unit || '',
          threshold.totalQty, threshold.exceeds, threshold.warning, JSON.stringify(requestedDocs),
          oldMax, location, needsPha, hasEmergency
        ).run();

        return json({ requestId, threshold, requested_docs: requestedDocs });
      }

      return json({ error: 'Not Found' }, 404);
    } catch (err: any) {
      return json({ error: err.message || 'Internal Server Error' }, 500);
    }
  }
};
