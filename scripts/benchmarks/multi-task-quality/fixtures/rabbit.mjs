export async function handoff({ publish, ack, requeue, message }) {
  await publish(message);
  await ack();
  return 'acked';
}
