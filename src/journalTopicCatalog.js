/** Lifestyle topic vocabulary and copy only; no persistence or runtime policy. */
export const JOURNAL_TOPICS=Object.freeze(['caffeine','alcohol','late_meal','exercise_note','travel','stress','late_sleep','screen_before_bed','nap','meditation','hydration','late_sweets','morning_sunlight','sauna','cold_shower','big_meal','sickness','late_work','social']);
export const JOURNAL_TOPIC_ICONS=Object.freeze(Object.fromEntries(JOURNAL_TOPICS.map((topic,index)=>[topic,['☕','🍺','🍽','🏃','✈️','🧠','😴','📱','😴','🧘','💧','🍰','🌞','🧖','🥶','🍜','🤒','💼','🎉'][index]])));
export const JOURNAL_TOPIC_ALIASES=Object.freeze({
 caffeine:['caffeine','coffee','咖啡因','咖啡','cà phê','ca phe'],
 alcohol:['alcohol','beer','wine','drink','酒精','喝酒','酒','rượu bia','ruou bia','rượu','ruou','bia'],
 late_meal:['late meal','late dinner','宵夜','晚餐','吃很晚','ăn muộn','an muon','ăn khuya','an khuya'],
 exercise_note:['exercise','workout','運動','tập luyện','tap luyen','tập thể dục','tap the duc'],
 travel:['travel','trip','旅行','出差','du lịch','du lich','đi xa','di xa'],
 stress:['stress','stressed','壓力','căng thẳng','cang thang'],
 late_sleep:['late sleep','late bedtime','晚睡','熬夜','ngủ muộn','ngu muon','thức khuya','thuc khuya'],
 screen_before_bed:['screen before bed','phone before bed','bedtime phone','滑手機','睡前手機','睡前滑手機','dùng điện thoại trước khi ngủ','dung dien thoai truoc khi ngu','lướt điện thoại','luot dien thoai'],
 nap:['nap','napped','午睡','ngủ trưa','ngu trua'],
 meditation:['meditation','meditated','deep breathing','冥想','深呼吸','thiền','thien','hít thở sâu','hit tho sau'],
 hydration:['hydration','enough water','drank water','喝水','水喝得夠','喝夠水','喝足夠的水','uống đủ nước','uong du nuoc','uống nước','uong nuoc'],
 late_sweets:['late sweets','evening sweets','sweets at night','晚上吃甜食','晚間甜食','ăn đồ ngọt buổi tối','an do ngot buoi toi','đồ ngọt buổi tối','do ngot buoi toi'],
 morning_sunlight:['morning sunlight','morning sun','曬太陽','早上曬太陽','nắng buổi sáng','nang buoi sang','đón nắng','don nang'],
 sauna:['sauna','hot bath','三溫暖','泡澡','xông hơi','xong hoi','ngâm bồn','ngam bon'],
 cold_shower:['cold shower','冷水澡','沖冷水澡','tắm nước lạnh','tam nuoc lanh'],
 big_meal:['big meal','large meal','very full','吃很飽','大餐','ăn rất no','an rat no','ăn bữa lớn','an bua lon'],
 sickness:['sickness','sick','unwell','身體不舒服','不舒服','感冒','生病','không khỏe','khong khoe','bị ốm','bi om','cảm lạnh','cam lanh'],
 late_work:['late work','worked late','overtime','加班','工作到很晚','làm thêm giờ','lam them gio','làm việc muộn','lam viec muon'],
 social:['social','socializing','gathering','聚會','社交活動','聚餐','gặp gỡ bạn bè','gap go ban be','tụ họp','tu hop','giao lưu','giao luu'],
});
const copy={
 'zh-TW':{
  names:['咖啡因','酒精','晚餐／宵夜','運動感受','旅行','壓力','晚睡習慣','睡前手機','午睡','冥想／深呼吸','喝水充足','晚上甜食','早晨陽光','三溫暖／泡澡','冷水澡','大餐','身體不適','加班','聚會／社交'],
  variants:[
   ['這天有喝咖啡、茶，或其他含咖啡因的飲料嗎？','這天有攝取咖啡因嗎？','回想這天，有喝到含咖啡因的東西嗎？'],
   ['這天有喝酒嗎？','這天有小酌一下嗎？','回想這天，有喝到酒精飲料嗎？'],
   ['這天有很晚才吃飯，或吃宵夜嗎？','這天有吃較晚的餐點嗎？','回想這天，有晚餐吃很晚或加吃宵夜嗎？'],
   ['這天有運動嗎？','這天有安排運動或訓練嗎？','回想這天，有動一動、運動一下嗎？'],
   ['這天有旅行或出差嗎？','這天有出遠門嗎？','回想這天，有在旅途中嗎？'],
   ['這天有覺得壓力大嗎？','這天有感到緊繃或有壓力嗎？','回想這天，有被壓力追著跑嗎？'],
   ['這天有比平常晚睡嗎？','這天有熬夜嗎？','回想這天，有拖到比較晚才上床嗎？'],
   ['睡前一小時有滑手機嗎？','這天睡前一小時，有看手機嗎？','準備睡覺前那一小時，有滑一下手機嗎？'],
   ['白天有午睡嗎？','這天白天有睡個午覺嗎？','這天有在白天小睡一下嗎？'],
   ['有冥想或做深呼吸嗎？','這天有留點時間冥想、深呼吸嗎？','這天有做冥想或深呼吸練習嗎？'],
   ['水喝得夠嗎？（「有」就是喝得夠）','這天有喝足夠的水嗎？','回想這天，喝水量有夠嗎？'],
   ['晚上有吃甜食嗎？','這天晚上有吃點甜的嗎？','入夜後，有吃甜點或甜食嗎？'],
   ['早上有曬到太陽嗎？','這天早晨有接觸到陽光嗎？','早上有出去曬一下太陽嗎？'],
   ['有洗三溫暖或泡澡嗎？','這天有蒸桑拿、洗三溫暖或泡澡嗎？','這天有用三溫暖或熱水泡澡放鬆嗎？'],
   ['有沖冷水澡嗎？','這天洗澡有用冷水沖一下嗎？','這天有洗冷水澡嗎？'],
   ['有吃很飽或吃大餐嗎？','這天有哪一餐吃得特別飽嗎？','這天有大吃一頓嗎？'],
   ['身體有不舒服嗎？例如感冒、喉嚨痛。','這天身體有點不適嗎？像是感冒或喉嚨痛。','回想這天，有覺得身體不太舒服嗎？'],
   ['有加班或工作到很晚嗎？','這天有忙工作忙到很晚嗎？','這天有加班嗎？'],
   ['有聚會或社交活動嗎？','這天有和人聚聚、參加社交活動嗎？','這天有安排聚會嗎？'],
  ],
 },
 en:{
  names:['Caffeine','Alcohol','Late meals','Exercise experience','Travel','Stress','Late sleep','Phone before bed','Nap','Meditation / breathing','Enough water','Evening sweets','Morning sunlight','Sauna / hot bath','Cold shower','Big meal','Feeling unwell','Working late','Social time'],
  variants:[
   ['Did you have coffee, tea, or anything else with caffeine?','Any caffeine that day?','Thinking back, did you have a caffeinated drink?'],
   ['Did you have any alcohol?','Any drinks with alcohol that day?','Thinking back, did you have a drink?'],
   ['Did you eat dinner late or have a late-night snack?','Any late meals that day?','Did a meal or snack happen late at night?'],
   ['Did you exercise that day?','Did you fit in a workout?','Thinking back, did you get some exercise?'],
   ['Did you travel or go on a work trip?','Were you away on a trip that day?','Any traveling that day?'],
   ['Did you feel stressed that day?','Was there some stress in your day?','Did things feel a bit tense that day?'],
   ['Did you go to bed later than usual?','Did you stay up late that night?','Was bedtime later than your usual routine?'],
   ['Did you use your phone in the hour before bed?','Any phone scrolling in the last hour before sleep?','Was your phone out during the hour before bedtime?'],
   ['Did you take a nap during the day?','Any daytime nap?','Did you get a little daytime sleep?'],
   ['Did you meditate or practice deep breathing?','Did you make time for meditation or deep breaths?','Any meditation or deep-breathing practice that day?'],
   ['Did you drink enough water? (Yes means enough.)','Was your water intake enough that day?','Did you manage to have enough water?'],
   ['Did you have sweets in the evening?','Any sweet treats that evening?','Did you eat something sweet at night?'],
   ['Did you get some morning sunlight?','Did you spend any time in the morning sun?','Any sunshine early in the day?'],
   ['Did you use a sauna or take a hot bath?','Any sauna time or a soak in a hot bath?','Did you relax in a sauna or hot bath that day?'],
   ['Did you take a cold shower?','Any cold water during your shower?','Did you shower with cold water that day?'],
   ['Did you have a big meal or eat until very full?','Was any meal especially filling?','Did you have a large meal that day?'],
   ['Did you feel unwell, such as a cold or sore throat?','Was your body feeling a little under the weather?','Did you feel sick or unwell that day?'],
   ['Did you work overtime or work late?','Did work keep you busy until late?','Any late working hours that day?'],
   ['Did you go to a gathering or do something social?','Any time spent socializing that day?','Did you meet up with people that day?'],
  ],
 },
 vi:{
  names:['Caffeine','Rượu bia','Ăn muộn','Trải nghiệm tập luyện','Du lịch','Căng thẳng','Ngủ muộn','Điện thoại trước khi ngủ','Ngủ trưa','Thiền / hít thở sâu','Uống đủ nước','Đồ ngọt buổi tối','Nắng buổi sáng','Xông hơi / ngâm bồn','Tắm nước lạnh','Ăn no','Không khỏe','Làm việc muộn','Gặp gỡ / giao lưu'],
  variants:[
   ['Bạn có uống cà phê, trà hoặc đồ uống chứa caffeine không?','Hôm đó bạn có dùng caffeine không?','Nhớ lại xem, bạn có uống gì chứa caffeine không?'],
   ['Bạn có uống rượu bia không?','Hôm đó có nhâm nhi đồ uống có cồn không?','Nhớ lại xem, bạn có uống chút rượu bia không?'],
   ['Bạn có ăn tối muộn hoặc ăn khuya không?','Hôm đó có bữa nào ăn muộn không?','Bạn có ăn gì vào lúc khuya không?'],
   ['Hôm đó bạn có tập luyện không?','Bạn có dành thời gian vận động không?','Nhớ lại xem, bạn có tập thể dục không?'],
   ['Bạn có đi du lịch hoặc công tác không?','Hôm đó bạn có đi xa không?','Bạn có đang trong một chuyến đi không?'],
   ['Hôm đó bạn có thấy căng thẳng không?','Bạn có cảm thấy áp lực trong ngày không?','Hôm đó có điều gì khiến bạn căng thẳng không?'],
   ['Bạn có đi ngủ muộn hơn thường lệ không?','Tối đó bạn có thức khuya không?','Giờ đi ngủ có trễ hơn mọi khi không?'],
   ['Bạn có dùng điện thoại trong một giờ trước khi ngủ không?','Trước khi ngủ khoảng một giờ, bạn có lướt điện thoại không?','Bạn có xem điện thoại trong giờ cuối trước khi ngủ không?'],
   ['Ban ngày bạn có ngủ trưa không?','Hôm đó bạn có chợp mắt ban ngày không?','Bạn có ngủ một giấc ngắn vào ban ngày không?'],
   ['Bạn có thiền hoặc hít thở sâu không?','Hôm đó bạn có dành chút thời gian thiền hay thở sâu không?','Bạn có thực hành thiền hoặc hít thở sâu không?'],
   ['Bạn có uống đủ nước không? (Có nghĩa là đủ.)','Hôm đó lượng nước bạn uống có đủ không?','Bạn có nhớ uống đủ nước trong ngày không?'],
   ['Buổi tối bạn có ăn đồ ngọt không?','Tối đó bạn có ăn món gì ngọt không?','Bạn có ăn bánh kẹo hoặc đồ ngọt vào buổi tối không?'],
   ['Buổi sáng bạn có đón nắng không?','Sáng hôm đó bạn có tiếp xúc với ánh nắng không?','Bạn có ra ngoài đón chút nắng buổi sáng không?'],
   ['Bạn có xông hơi hoặc ngâm bồn nước nóng không?','Hôm đó bạn có thư giãn bằng xông hơi hay ngâm bồn không?','Bạn có đi xông hơi hoặc ngâm mình trong nước nóng không?'],
   ['Bạn có tắm nước lạnh không?','Hôm đó lúc tắm bạn có xả nước lạnh không?','Bạn có thử tắm bằng nước lạnh hôm đó không?'],
   ['Bạn có ăn rất no hoặc ăn một bữa lớn không?','Hôm đó có bữa nào khiến bạn no căng không?','Bạn có ăn một bữa thật nhiều không?'],
   ['Bạn có thấy không khỏe, như cảm lạnh hoặc đau họng không?','Hôm đó bạn có thấy không khỏe, chẳng hạn cảm lạnh hay đau họng không?','Bạn có cảm thấy bị ốm hoặc khó chịu trong người không?'],
   ['Bạn có làm thêm giờ hoặc làm việc đến muộn không?','Hôm đó công việc có kéo dài tới khuya không?','Bạn có phải làm việc muộn hôm đó không?'],
   ['Bạn có tụ họp hoặc tham gia hoạt động giao lưu không?','Hôm đó bạn có gặp gỡ mọi người không?','Bạn có dành thời gian gặp bạn bè hay giao lưu không?'],
  ],
 },
};
export const JOURNAL_TOPIC_COPY=Object.freeze(Object.fromEntries(Object.entries(copy).map(([locale,value])=>[locale,Object.freeze({names:Object.freeze(value.names),variants:Object.freeze(value.variants.map(values=>Object.freeze(values)))})])));
/** Match the longest explicit alias so a specific habit wins over a broad one. */
export function journalTopicInText(text){
 const normalize=value=>String(value??'').normalize('NFD').replace(/\p{M}/gu,'').replaceAll('đ','d').replaceAll('Đ','D').toLowerCase();
 const value=normalize(text),matches=[];
 for(const topic of JOURNAL_TOPICS)for(const raw of [topic,topic.replaceAll('_',' '),...JOURNAL_TOPIC_ALIASES[topic]]){
  const alias=normalize(raw),escaped=alias.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const found=/[一-龥]/u.test(alias)?value.includes(alias):new RegExp(`(^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`,'u').test(value);
  if(found)matches.push({topic,length:alias.length});
 }
 return matches.sort((a,b)=>b.length-a.length||JOURNAL_TOPICS.indexOf(a.topic)-JOURNAL_TOPICS.indexOf(b.topic))[0]?.topic??null;
}

// A loose alias finds the topic; it does not establish an omitted qualifier.
// In particular, drinking some water never proves that intake was sufficient.
export function journalTopicEvidence(text,category){
 const value=String(text??'').normalize('NFD').replace(/\p{M}/gu,'').replaceAll('đ','d').toLowerCase();
 if(value.trim().replace(/[-_ ]/g,'')===category.replaceAll('_',''))return true;
 const qualifier={
  hydration:/水喝得夠|喝夠水|喝足(?:夠)?(?:的)?水|足夠(?:的)?水|enough\s+water|well\s+hydrated|uong\s+du\s+nuoc|nuoc\s+du/,
  screen_before_bed:/睡前|入睡前|before\s+(?:bed|sleep|bedtime)|bedtime|truoc\s+khi\s+ngu/,
  morning_sunlight:/早上|早晨|清晨|morning|buoi\s+sang/,
  late_meal:/宵夜|消夜|吃很晚|很晚.*吃|吃.*很晚|晚餐.*晚|late\s*(?:meal|dinner)|an\s+(?:muon|khuya)/,
 }[category];
 if(!qualifier)return true;
 return value.split(/[,;.!?，；。！？]/u).some(clause=>qualifier.test(clause)&&JOURNAL_TOPIC_ALIASES[category].some(alias=>clause.includes(alias.normalize('NFD').replace(/\p{M}/gu,'').replaceAll('đ','d').toLowerCase())));
}
export function journalTopicClarification(category,locale='zh-TW'){
 const index=JOURNAL_TOPICS.indexOf(category),name=(JOURNAL_TOPIC_COPY[locale]??JOURNAL_TOPIC_COPY.en).names[index];
 return ({
  'zh-TW':`這筆還沒記下。請補充「${name}」的細節，或用 /journal 回答這題。`,
  en:`This has not been saved yet. Please clarify “${name}”, or answer this question in /journal.`,
  vi:`Mục này chưa được lưu. Hãy nói rõ hơn về “${name}”, hoặc trả lời câu hỏi này trong /journal.`,
 })[locale]??`This has not been saved yet. Please answer this question in /journal.`;
}
