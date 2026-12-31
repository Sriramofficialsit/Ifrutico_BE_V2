// Ticket email for a paid offer booking: QR code (inline image), booking code, branch, visit date, people, amount.
const QRCode = require("qrcode");
const transporter = require("./mailer");
const mail = require("./mailLayout");
const Settings = require("../models/settings.model");

const publicBase = () => (process.env.PUBLIC_URL || process.env.FRONTEND_URL || "https://ifrutico.com").replace(/\/+$/, "");
const ticketUrl = (token) => `${publicBase()}/offer-ticket/${token}`;
const QR_CID = "ticket-qr@ifrutico";

const rs = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const fmtVisit = (ymd) =>
  new Date(`${ymd}T00:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

const qrPng = (token) => QRCode.toBuffer(ticketUrl(token), { type: "png", width: 440, margin: 1, errorCorrectionLevel: "M", color: { dark: "#1E3932", light: "#FFFFFF" } });

const buildTicketEmail = (b, brand = {}, logoSrc) => {
  const M = mail.P;
  const br = b.branchInfo || {};
  const where = [br.area, br.city].filter(Boolean).join(", ");
  const url = ticketUrl(b.token);
  const body = `
    <tr><td class="px" style="padding:34px 40px 6px;" align="center">
      ${mail.eyebrow("Booking confirmed")}
      ${mail.heading(b.offerTitle, 24)}
      <p style="margin:10px 0 0;font-size:15px;line-height:1.7;color:${M.soft};">Hi ${mail.esc(b.customer.name)}, your payment was successful. Show this QR code at the counter when you arrive.</p>
    </td></tr>
    <tr><td align="center" style="padding:22px 40px 4px;">
      <div style="display:inline-block;padding:14px;background:#ffffff;border:1px solid ${M.line};border-radius:16px;">
        <img src="cid:${QR_CID}" alt="Booking QR code" width="220" height="220" style="display:block;width:220px;height:220px;">
      </div>
      <div style="margin-top:12px;font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:20px;font-weight:700;letter-spacing:3px;color:${M.ink};">${mail.esc(b.code)}</div>
      <div style="margin-top:4px;font-size:12px;color:${M.faint};">Booking code · staff can also type this in</div>
    </td></tr>
    <tr><td class="px" style="padding:22px 40px 0;">
      ${mail.infoPanel([
        ["Visit date", mail.esc(fmtVisit(b.visitDate))],
        ["Branch", `${mail.esc(br.name)}${where ? `<div style="font-weight:400;color:${M.soft};font-size:13px;margin-top:2px;">${mail.esc(where)}</div>` : ""}`],
        ...(br.address ? [["Address", `<span style="font-weight:400;">${mail.esc(br.address)}</span>`]] : []),
        ...(br.hours ? [["Hours", mail.esc(br.hours)]] : []),
        ...(br.phone ? [["Branch phone", mail.esc(br.phone)]] : []),
        ["People", `${b.people} × ${mail.esc(rs(b.pricePerPerson))}`],
        ["Total paid", `<span style="color:${M.accent};font-size:16px;">${mail.esc(rs(b.amount))}</span>`],
        ["Payment ID", `<span style="font-family:Consolas,Menlo,monospace;font-weight:500;font-size:12px;">${mail.esc(b.razorpay?.paymentId || "-")}</span>`],
      ])}
    </td></tr>
    <tr><td class="px" align="center" style="padding:6px 40px 0;">
      ${mail.button("View your ticket", url)}
      ${br.mapLink ? `<div style="margin-top:10px;font-size:13px;"><a href="${mail.esc(br.mapLink)}" style="color:${M.accent};text-decoration:none;font-weight:600;">Get directions to the branch →</a></div>` : ""}
    </td></tr>
    <tr><td class="px" style="padding:22px 40px 34px;">
      <div style="padding:14px 16px;background:${M.warm};border:1px solid ${M.line};border-radius:10px;font-size:13px;line-height:1.6;color:${M.soft};">
        This ticket is valid once, for ${b.people} ${b.people === 1 ? "person" : "people"}, at the branch and date above. Please keep the QR code private: anyone holding it can use the booking.
      </div>
    </td></tr>`;
  return mail.layout({
    title: `Your ${b.offerTitle} booking`,
    preheader: `${b.code} · ${fmtVisit(b.visitDate)} · ${br.name} · ${b.people} ${b.people === 1 ? "person" : "people"}`,
    body, brand, logoSrc,
    footerNote: "You received this email because you booked an offer on ifrutico.com.",
  });
};

// Throws on failure; caller records the error on the booking
const sendTicketEmail = async (b) => {
  const [brand, qr] = await Promise.all([
    Settings.findOne().select("shopName address phoneNumber").lean(),
    qrPng(b.token),
  ]);
  const shop = String(brand?.shopName || "Ifrutico").replace(/["\r\n<>]/g, "");
  await transporter.sendMail({
    from: `"${shop}" <${process.env.MAIL_USER}>`,
    to: b.customer.email,
    subject: `Booking confirmed: ${b.offerTitle} · ${b.code}`,
    html: buildTicketEmail(b, brand || {}, mail.hasLogo() ? `cid:${mail.LOGO_CID}` : undefined),
    attachments: [
      ...mail.logoAttachment(),
      { filename: `ticket-${b.code}.png`, content: qr, cid: QR_CID, contentType: "image/png" },
    ],
  });
};

module.exports = { sendTicketEmail, ticketUrl, fmtVisit };
