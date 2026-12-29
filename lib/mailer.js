import nodemailer from 'nodemailer';

// Direct Zoho SMTP sending from the dashboard (Vercel), bypassing n8n.
// Env: SMTP_PASS (Zoho app password, required), SMTP_USER, SMTP_HOST, SMTP_PORT, SMTP_FROM.
export function smtpConfigured() {
  return Boolean(process.env.SMTP_PASS);
}

export async function sendMail({ to, cc, subject, text, html }) {
  const user = process.env.SMTP_USER || 'care@frulogistics.com';
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtppro.zoho.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: { user, pass: process.env.SMTP_PASS },
  });
  await transporter.sendMail({
    from: process.env.SMTP_FROM || user,
    to,
    ...(cc ? { cc } : {}),
    subject,
    text,
    ...(html ? { html } : {}),
  });
}
