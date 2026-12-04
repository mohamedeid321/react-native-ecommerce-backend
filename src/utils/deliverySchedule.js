export function scheduledDeliveryDate(now=new Date(),cutoffHour=22){
 const parts=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"}).formatToParts(now).map(p=>[p.type,p.value]));
 const date=new Date(Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day)+(Number(parts.hour)>=cutoffHour?2:1)));
 return date.toISOString().slice(0,10);
}

export const defaultDeliverySchedule = () => ({ startMinute: 14 * 60, endMinute: 22 * 60, periods: 2 });

export function validDeliverySchedule(schedule) {
 const { startMinute, endMinute, periods } = schedule ?? {};
 return !!schedule && typeof schedule === "object" && !Array.isArray(schedule) &&
  Object.keys(schedule).every(key => ["startMinute", "endMinute", "periods"].includes(key)) &&
  [startMinute,endMinute,periods].every(Number.isInteger) &&
  startMinute >= 0 && endMinute < 1440 && endMinute > startMinute &&
  periods >= 1 && periods <= 24 && endMinute - startMinute >= periods;
}

export function splitDeliveryWindows(schedule) {
 const {startMinute,endMinute,periods} = validDeliverySchedule(schedule) ? schedule : defaultDeliverySchedule();
 const boundary = index => startMinute + Math.floor((endMinute-startMinute)*index/periods);
 return Array.from({length:periods},(_,i)=>({startMinute:boundary(i),endMinute:boundary(i+1)}));
}

export function findDeliveryWindow(schedule, requested) {
 if (!requested || typeof requested !== "object" || Array.isArray(requested)) return undefined;
 return splitDeliveryWindows(schedule).find(window =>
  window.startMinute === requested.startMinute && window.endMinute === requested.endMinute);
}
