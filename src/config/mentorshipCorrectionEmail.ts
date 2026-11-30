export const mentorshipCorrectionEmail = {
  id: "mentorship_mentor_correction_requested",
  name: "Mentorship Upgrade Corrections Requested",
  category: "Mentorship",
  subject: "Please update your RIQS mentorship upgrade submission",
  description: "Sent to the graduate when their assigned mentor returns an upgrade request for corrections.",
  body: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #172a46;">
  <h2>Corrections requested for your mentorship upgrade</h2>
  <p>Dear <strong>{{name}}</strong>,</p>
  <p>Your mentor has returned your upgrade request so you can correct your submission.</p>
  <div style="padding: 16px; border-left: 4px solid #b98927; background-color: #faf5e8;">
    <strong>Your mentor’s notes</strong><br>
    {{notes}}
  </div>
  <p>Open <strong>Mentorship</strong> in the RIQS Members Portal, replace the files listed in the notes, and select <strong>Resubmit to Mentor</strong> when you are ready.</p>
  <p><a href="{{mentorshipUrl}}" style="display: inline-block; background-color: #172a46; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none;">Open Mentorship</a></p>
  <p>Regards,<br><strong>RIQS Secretariat</strong><br>Rwanda Institute of Quantity Surveyors</p>
</div>`,
};

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function mentorshipCorrectionEmailPayload(name: string, notes: string) {
  const frontend = process.env.FRONTEND_URL?.split(",").map(origin => origin.trim()).find(Boolean);
  return {
    name: escapeHtml(name),
    notes: escapeHtml(notes).replace(/\r\n?|\n/g, "<br>"),
    mentorshipUrl: escapeHtml(new URL("/dashboard/mentorship", frontend || "http://localhost:3000").href),
  };
}
