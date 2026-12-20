export async function expirePartition(sql, partition, cutoff) {
  if (!/^p\d{2}$/.test(partition) || !Number.isInteger(cutoff) || cutoff < 1 || cutoff > 65535) {
    throw new Error('Invalid partition or retention cutoff');
  }
  const partitions = (await sql("SELECT PARTITION_NAME,PARTITION_DESCRIPTION FROM information_schema.PARTITIONS "
    + "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='archive_event' ORDER BY PARTITION_ORDINAL_POSITION;"))
    .split('\n').map(line => line.split('\t'));
  const found = partitions.find(([name]) => name === partition);
  if (!found) {
    const fence = Number(await sql('SELECT min_day FROM archive_retention_policy WHERE id=1;'));
    if (fence >= cutoff) return { alreadyRemoved:true };
    throw new Error('Expected expired partition is absent before the cutoff is sealed');
  }
  if (partitions[0][0] !== partition || Number(found[1]) !== cutoff) {
    throw new Error('Requested partition is not the oldest sealed range');
  }

  // This commit fences late writes even when the subsequent DDL times out.
  await sql('UPDATE archive_retention_policy SET min_day=GREATEST(min_day,' + cutoff + ') WHERE id=1;');
  const result = await sql('SET SESSION lock_wait_timeout=1; SET @started=CURRENT_TIMESTAMP(6); '
    + 'ALTER TABLE archive_event DROP PARTITION ' + partition + '; '
    + 'SELECT TIMESTAMPDIFF(MICROSECOND,@started,CURRENT_TIMESTAMP(6));');
  return { alreadyRemoved:false, mysqlMs:Number(result)/1000 };
}
