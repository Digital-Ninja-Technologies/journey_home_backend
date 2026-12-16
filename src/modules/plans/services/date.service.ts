// Advances a date by one month while preserving its billing day.
export function addOneMonthPreservingBillingDay(from: Date): Date {
  // Stores the result of Date in source.
  const source = new Date(from);

  // get te day
  const intendedDay = source.getUTCDate();
  const targetMonth = source.getUTCMonth() + 1;
  const targetYear = source.getUTCFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = targetMonth % 12;
  const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const day = Math.min(intendedDay, lastDay);
  
  return new Date(Date.UTC(
    targetYear,
    normalizedMonth,
    day,
    source.getUTCHours(),
    source.getUTCMinutes(),
    source.getUTCSeconds(),
    source.getUTCMilliseconds(),
  ));
}

/**
 * Return the first monthly occurrence after `after`, always calculated from the
 * original anchor. This prevents Jan 31 -> Feb 28 -> Mar 28 drift: the next
 * date after February remains March 31 (or the last day of that month).
 * All billing dates are UTC instants so Render host timezone does not affect them.
 */
export function nextAnchoredBillingDate(anchor: Date, after: Date): Date {
  const anchorDay = anchor.getUTCDate();
  const afterMonth = after.getUTCMonth();
  const afterYear = after.getUTCFullYear();
  let monthIndex = afterYear * 12 + afterMonth + 1;
  let candidate = anchoredDateForMonth(anchor, anchorDay, monthIndex);
  if (candidate.getTime() <= after.getTime()) {
    monthIndex += 1;
    candidate = anchoredDateForMonth(anchor, anchorDay, monthIndex);
  }
  return candidate;
}

function anchoredDateForMonth(anchor: Date, day: number, monthIndex: number): Date {
  const year = Math.floor(monthIndex / 12);
  const month = monthIndex % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    year, month, Math.min(day, lastDay), anchor.getUTCHours(),
    anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds(),
  ));
}
