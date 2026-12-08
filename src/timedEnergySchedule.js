import {localDate,localTime} from './time.js';
export const predictionDue=at=>localTime(at,'Asia/Taipei')>='21:10'&&localTime(at,'Asia/Taipei')<'21:25';

// The scheduled instant comes from the signed extras request, not its arrival.
export function energySlot(tick,now,tz){
 if(!(tick instanceof Date)||!Number.isFinite(+tick)||+tick>+now||+now- +tick>=3600000)return null;
 const hhmm=localTime(tick,tz),day=localDate(tick,tz),hour=Number(hhmm.slice(0,2));
 if(![15,18,21].includes(hour)||!hhmm.endsWith(':10')||localDate(now,tz)!==day||localTime(now,tz).slice(0,2)!==hhmm.slice(0,2))return null;
 return {day,hour,overlap:hour===21&&predictionDue(tick)};
}
