import { EmailReminderSettings } from './EmailReminderSettings';
import { Schedule } from './Schedule';

export default function SchedulePanel({ onSignedOut }: { onSignedOut: () => void }) {
  return (
    <>
      <Schedule onSignedOut={onSignedOut} />
      <EmailReminderSettings onSignedOut={onSignedOut} />
    </>
  );
}
