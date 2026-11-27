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

    // 4. ส่งอีเมลอนุมัติสั่งซื้อ / แจ้งตีกลับแก้ไข / ไม่อนุมัติ อัตโนมัติ
    if (data.action === 'SEND_EMAIL') {
      const statusMap = {
        APPROVE: { subject: `✅ [อนุมัติการสั่งซื้อสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'อนุมัติให้ดำเนินการจัดซื้อได้ (Approved)' },
        REVISION: { subject: `⚠️ [แก้ไขข้อมูลคำขอสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'ส่งกลับเพื่อแก้ไขข้อมูล/เอกสาร (Revision Required)' },
        REJECT: { subject: `❌ [ไม่อนุมัติคำขอสารเคมี] เลขคำขอ ${data.requestId}`, badge: 'ไม่อนุมัติ (Rejected)' }
      };
      const meta = statusMap[data.decision];

      const htmlBody = `
        <div style="font-family: Tahoma, sans-serif; line-height: 1.6;">
          <h3>แจ้งผลการพิจารณาคำขอสารเคมี (${data.requestId})</h3>
          <p>เรียน คุณ ${data.requesterName},</p>
          <p><strong>สถานะผลการพิจารณาโดย Safety:</strong> ${meta.badge}</p>
          <ul>
            <li><strong>ปริมาณที่ขอ:</strong> ${data.quantityText}</li>
            <li><strong>วัตถุประสงค์:</strong> ${data.purpose}</li>
            ${data.reviewNote ? `<li><strong>หมายเหตุจาก Safety:</strong> ${data.reviewNote}</li>` : ''}
          </ul>
          ${data.decision === 'APPROVE'
            ? '<p>ท่านสามารถใช้อีเมลฉบับนี้แนบประกอบการสั่งซื้อ และเมื่อได้รับ <b>Item Name / Item Number</b> จากระบบ Maximo แล้ว กรุณากลับเข้ามาอัปเดตในระบบเพื่อออกป้าย NFPA 704 ต่อไป</p>'
            : '<p>กรุณาเข้าสู่ระบบเพื่อตรวจสอบรายละเอียดและดำเนินการแก้ไข</p>'}
        </div>`;

      MailApp.sendEmail({
        to: data.to,
        cc: SAFETY_CC_EMAIL,
        subject: meta.subject,
        htmlBody: htmlBody
      });
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.toString() });
  }
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
