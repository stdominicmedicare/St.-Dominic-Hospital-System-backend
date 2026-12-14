/**
 * Cron-friendly day-before appointment SMS reminders.
 *
 * Usage:
 *   node scripts/send-appointment-reminders.js
 *   node scripts/send-appointment-reminders.js 2026-11-10
 *
 * Requires backend/.env (Supabase + SMS_*). Uses service role via appointmentService.
 */
import 'dotenv/config';
import { sendAppointmentReminders } from '../src/services/appointmentService.js';

const date = process.argv[2] || null;

const result = await sendAppointmentReminders({
  date,
  actor: { id: null, email: 'cron@local', role: 'Admin' },
});

console.log(JSON.stringify(result, null, 2));
process.exit(result.failed > 0 ? 1 : 0);
