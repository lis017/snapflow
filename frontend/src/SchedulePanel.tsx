import { EmailReminderSettings } from './EmailReminderSettings';
import { Schedule } from './Schedule';
import { ScheduleRecommendations } from './ScheduleRecommendations';

export default function SchedulePanel({ onSignedOut }: { onSignedOut: () => void }) {
  return (
    <>
      <ScheduleRecommendations onSignedOut={onSignedOut} />
      <Schedule onSignedOut={onSignedOut} />
      <EmailReminderSettings onSignedOut={onSignedOut} />
    </>
  );
}
