// ตั้งค่า ID ของโฟลเดอร์หลักบน Google Drive และรหัสลับให้ตรงกับใน Cloudflare Workers
const ROOT_DRIVE_FOLDER_ID = '1qVIGzJhQuzMs20panf2zNDecX3U2ylOR';
const SHARED_SECRET = 'ใส่รหัสลับชุดเดียวกับ_GAS_SHARED_SECRET';
const SAFETY_CC_EMAIL = 'eakkamonb@siemens.com'; // อีเมล CC ฝ่าย Safety (ถ้ามี)

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (data.secret !== SHARED_SECRET) {
      return jsonResponse({ ok: false, error: 'Invalid secret' });
    }

    const rootFolder = DriveApp.getFolderById(ROOT_DRIVE_FOLDER_ID);

    // 1. สร้างโฟลเดอร์สารเคมีใหม่ + อัปโหลด SDS (เปิดสิทธิ์ Anyone with link สำหรับ QR Code)
    if (data.action === 'INIT_CHEMICAL_FOLDER') {
      const folder = rootFolder.createFolder(data.folderName);

      const sdsBlob = Utilities.newBlob(Utilities.base64Decode(data.sdsBase64), 'application/pdf', data.sdsFileName);
      const sdsFile = folder.createFile(sdsBlob);
      // เปิดสิทธิ์ให้สแกน QR Code จากป้าย NFPA เข้าดูไฟล์ SDS ได้ทันทีโดยไม่ต้องล็อกอิน
      sdsFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

      let photoUrl = null;
      if (data.photoBase64) {
        const photoBlob = Utilities.newBlob(Utilities.base64Decode(data.photoBase64), 'image/jpeg', 'Chemical_Photo.jpg');
        photoUrl = folder.createFile(photoBlob).getUrl();
      }

      let extraDocUrl = null;
      if (data.extraDocBase64) {
        const extraBlob = Utilities.newBlob(Utilities.base64Decode(data.extraDocBase64), 'application/pdf', 'Supporting_Doc_License_or_PHA.pdf');
        extraDocUrl = folder.createFile(extraBlob).getUrl();
      }

      return jsonResponse({
        ok: true,
        folderId: folder.getId(),
        sdsViewUrl: sdsFile.getUrl(),
        photoUrl: photoUrl,
        extraDocUrl: extraDocUrl
      });
    }

    // 2. เปลี่ยนชื่อโฟลเดอร์เมื่อผู้ขออัปเดตเลข Maximo ([ItemNumber]_[ItemName])
    if (data.action === 'RENAME_FOLDER_MAXIMO') {
      const folder = DriveApp.getFolderById(data.folderId);
      folder.setName(data.newFolderName);
      return jsonResponse({ ok: true });
    }

    // 3. บันทึกไฟล์ สอ.1 (.docx) หรือ ป้าย NFPA (.pdf) ที่ระบบสร้างเสร็จเก็บเข้าโฟลเดอร์เดียวกัน
    if (data.action === 'SAVE_GENERATED_DOC') {
      const folder = DriveApp.getFolderById(data.folderId);
      const blob = Utilities.newBlob(Utilities.base64Decode(data.fileBase64), data.mimeType, data.fileName);
      const file = folder.createFile(blob);
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      return jsonResponse({ ok: true, fileUrl: file.getUrl() });
    }

    // 4. ส่งอีเมลแจ้งผลตามขั้นตอนของสารเคมีใหม่ / สารเดิม
    //    APPROVE      : อนุมัติ (General -> สั่งซื้อและ register Maximo / สารเดิม)
    //    APPROVE_BEM  : BEM อนุมัติแล้ว -> สั่งซื้อและ register Maximo
    //    RETURN       : Safety ขอเอกสารเพิ่มจากแผนก (สารเคมีอันตราย)
    //    REVISION     : (สารเดิม) ส่งกลับแก้ไข
    //    REJECT       : ไม่อนุมัติ
    //    DOCS_SUBMITTED : แผนกส่งเอกสารแล้ว -> แจ้ง Safety (ไม่มี data.to ใช้ SAFETY_CC_EMAIL)
    if (data.action === 'SEND_EMAIL') {
      const statusMap = {
        APPROVE: { subject: `✅ [อนุมัติคำขอสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'อนุมัติ (Approved)' },
        APPROVE_BEM: { subject: `✅ [BEM อนุมัติสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'BEM อนุมัติแล้ว (Approved)' },
        RETURN: { subject: `📎 [ขอเอกสารเพิ่มเติม] เลขคำขอ ${data.requestId}`, badge: 'ขอเอกสารเพิ่มเติม (Request Documents)' },
        REVISION: { subject: `⚠️ [แก้ไขข้อมูลคำขอสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'ส่งกลับเพื่อแก้ไขข้อมูล/เอกสาร (Revision Required)' },
        REJECT: { subject: `❌ [ไม่อนุมัติคำขอสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'ไม่อนุมัติ (Rejected)' },
        DOCS_SUBMITTED: { subject: `📥 [แผนกส่งเอกสารแล้ว] เลขคำขอ ${data.requestId}`, badge: 'แผนกส่งเอกสารเพิ่มเติมแล้ว รอ Safety ทำ สอ.1 และส่ง BEM' }
      };
      const meta = statusMap[data.decision];
      if (!meta) return jsonResponse({ ok: false, error: 'Unknown decision' });

      let nextStep;
      if (data.decision === 'APPROVE' || data.decision === 'APPROVE_BEM') {
        nextStep = '<p>กรุณาดำเนินการ <b>สั่งซื้อและ register item ใน Maximo</b> จากนั้นกลับเข้ามาอัปเดต <b>Item Name / Item Number</b> ในระบบ เพื่อให้ Safety จัดทำป้าย NFPA 704 ต่อไป</p>';
      } else if (data.decision === 'RETURN') {
        const docs = (data.requestedDocs || []).map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('');
        nextStep = '<p><b>เอกสารที่ Safety ต้องการจากแผนก:</b></p><ol>' + docs + '</ol>' +
          '<p>กรุณาเข้าสู่ระบบ กรอกข้อมูลเพิ่มเติม พิมพ์แบบฟอร์ม BEM เซ็นชื่อ แล้วแนบเอกสารกลับมา จากนั้นกด Submit</p>';
      } else if (data.decision === 'DOCS_SUBMITTED') {
        nextStep = '<p>กรุณาเข้าสู่ระบบเพื่อตรวจเอกสาร จัดทำ สอ.1 และส่งเอกสารทั้งหมดให้ BEM อนุมัติ</p>';
      } else {
        nextStep = '<p>กรุณาเข้าสู่ระบบเพื่อตรวจสอบรายละเอียด</p>';
      }

      const isToSafety = data.decision === 'DOCS_SUBMITTED';
      const htmlBody = `
        <div style="font-family: Tahoma, sans-serif; line-height: 1.6;">
          <h3>${isToSafety ? 'แจ้งเตือน Safety' : 'แจ้งผลการพิจารณาคำขอสารเคมี'} (${esc(data.requestId)})</h3>
          <p>เรียน คุณ ${esc(isToSafety ? 'เจ้าหน้าที่ Safety' : data.requesterName)},</p>
          <p><strong>สถานะ:</strong> ${meta.badge}</p>
          <ul>
            <li><strong>ผู้ขอ:</strong> ${esc(data.requesterName)}</li>
            <li><strong>ปริมาณที่ขอ:</strong> ${esc(data.quantityText)}</li>
            <li><strong>วัตถุประสงค์:</strong> ${esc(data.purpose)}</li>
            ${data.reviewNote ? `<li><strong>หมายเหตุจาก Safety:</strong> ${esc(data.reviewNote)}</li>` : ''}
          </ul>
          ${nextStep}
        </div>`;

      const options = { subject: meta.subject, htmlBody: htmlBody };
      if (isToSafety) {
        options.to = SAFETY_CC_EMAIL;
      } else {
        options.to = data.to;
        options.cc = SAFETY_CC_EMAIL;
      }
      MailApp.sendEmail(options);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.toString() });
  }
}

function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
