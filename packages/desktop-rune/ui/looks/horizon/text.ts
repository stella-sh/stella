/** The look's own words, one row per locale in the order of `KEYS`. Constellations keep their Latin names everywhere, as star charts do. */
const KEYS = ["sunrise", "sunset", "drag", "moon0", "moon1", "moon2", "moon3", "moon4", "moon5", "moon6", "moon7", "night", "dawn", "morning", "midday", "afternoon", "golden", "dusk", "blue"] as const;

export type Words = Record<(typeof KEYS)[number], string>;

const ROWS: Record<string, string> = {
  en: "Sunrise|Sunset|Drag to move through the day|New moon|Waxing crescent|First quarter|Waxing gibbous|Full moon|Waning gibbous|Last quarter|Waning crescent|Night|First light|Morning|Midday|Afternoon|Golden hour|Dusk|Blue hour",
  ar: "شروق الشمس|غروب الشمس|اسحب للتنقل عبر اليوم|محاق|هلال متزايد|تربيع أول|أحدب متزايد|بدر|أحدب متناقص|تربيع أخير|هلال متناقص|الليل|الفجر|الصباح|الظهيرة|بعد الظهر|الساعة الذهبية|الغسق|الساعة الزرقاء",
  cs: "Východ slunce|Západ slunce|Tažením projdete celý den|Nov|Dorůstající srpek|První čtvrť|Dorůstající měsíc|Úplněk|Couvající měsíc|Poslední čtvrť|Couvající srpek|Noc|Svítání|Ráno|Poledne|Odpoledne|Zlatá hodinka|Soumrak|Modrá hodinka",
  da: "Solopgang|Solnedgang|Træk for at bevæge dig gennem dagen|Nymåne|Tiltagende månesegl|Første kvarter|Tiltagende måne|Fuldmåne|Aftagende måne|Sidste kvarter|Aftagende månesegl|Nat|Daggry|Morgen|Middag|Eftermiddag|Den gyldne time|Skumring|Den blå time",
  de: "Sonnenaufgang|Sonnenuntergang|Ziehen, um durch den Tag zu wandern|Neumond|Zunehmende Sichel|Erstes Viertel|Zunehmender Mond|Vollmond|Abnehmender Mond|Letztes Viertel|Abnehmende Sichel|Nacht|Morgendämmerung|Morgen|Mittag|Nachmittag|Goldene Stunde|Abenddämmerung|Blaue Stunde",
  el: "Ανατολή|Δύση|Σύρετε για να διατρέξετε τη μέρα|Νέα σελήνη|Αύξων μηνίσκος|Πρώτο τέταρτο|Αύξων αμφίκυρτος|Πανσέληνος|Φθίνων αμφίκυρτος|Τελευταίο τέταρτο|Φθίνων μηνίσκος|Νύχτα|Χάραμα|Πρωί|Μεσημέρι|Απόγευμα|Χρυσή ώρα|Σούρουπο|Γαλάζια ώρα",
  es: "Salida del sol|Puesta del sol|Arrastra para recorrer el día|Luna nueva|Luna creciente|Cuarto creciente|Gibosa creciente|Luna llena|Gibosa menguante|Cuarto menguante|Luna menguante|Noche|Alba|Mañana|Mediodía|Tarde|Hora dorada|Crepúsculo|Hora azul",
  fi: "Auringonnousu|Auringonlasku|Vedä kulkeaksesi päivän läpi|Uusikuu|Kasvava sirppi|Ensimmäinen neljännes|Kasvava kuu|Täysikuu|Vähenevä kuu|Viimeinen neljännes|Vähenevä sirppi|Yö|Aamunkoitto|Aamu|Keskipäivä|Iltapäivä|Kultainen hetki|Iltahämärä|Sininen hetki",
  fr: "Lever du soleil|Coucher du soleil|Faites glisser pour parcourir la journée|Nouvelle lune|Premier croissant|Premier quartier|Gibbeuse croissante|Pleine lune|Gibbeuse décroissante|Dernier quartier|Dernier croissant|Nuit|Aube|Matin|Midi|Après-midi|Heure dorée|Crépuscule|Heure bleue",
  he: "זריחה|שקיעה|גררו כדי לנוע לאורך היום|מולד הירח|סהר מתמלא|רבע ראשון|ירח מתמלא|ירח מלא|ירח מתמעט|רבע אחרון|סהר מתמעט|לילה|שחר|בוקר|צהריים|אחר הצהריים|שעת הזהב|דמדומים|השעה הכחולה",
  hi: "सूर्योदय|सूर्यास्त|दिन भर घूमने के लिए खींचें|अमावस्या|बढ़ता अर्धचंद्र|पहला चतुर्थांश|बढ़ता चंद्रमा|पूर्णिमा|घटता चंद्रमा|अंतिम चतुर्थांश|घटता अर्धचंद्र|रात|भोर|सुबह|दोपहर|अपराह्न|सुनहरा समय|सांझ|नीला समय",
  hu: "Napkelte|Napnyugta|Húzd végig a napon|Újhold|Növekvő holdsarló|Első negyed|Növekvő hold|Telihold|Fogyó hold|Utolsó negyed|Fogyó holdsarló|Éjszaka|Hajnal|Reggel|Dél|Délután|Aranyóra|Alkonyat|Kék óra",
  id: "Matahari terbit|Matahari terbenam|Seret untuk menjelajahi hari|Bulan baru|Bulan sabit awal|Kuartal pertama|Bulan cembung awal|Bulan purnama|Bulan cembung akhir|Kuartal terakhir|Bulan sabit akhir|Malam|Fajar|Pagi|Tengah hari|Sore|Jam emas|Senja|Jam biru",
  it: "Alba|Tramonto|Trascina per attraversare la giornata|Luna nuova|Luna crescente|Primo quarto|Gibbosa crescente|Luna piena|Gibbosa calante|Ultimo quarto|Luna calante|Notte|Prime luci|Mattina|Mezzogiorno|Pomeriggio|Ora dorata|Crepuscolo|Ora blu",
  ja: "日の出|日の入り|ドラッグして一日をたどる|新月|三日月|上弦の月|十三夜月|満月|居待月|下弦の月|有明月|夜|夜明け|朝|正午|午後|ゴールデンアワー|夕暮れ|ブルーアワー",
  ko: "일출|일몰|드래그하여 하루를 둘러보기|삭|초승달|상현달|차오르는 달|보름달|기우는 달|하현달|그믐달|밤|새벽|아침|한낮|오후|골든 아워|해 질 녘|블루 아워",
  nb: "Soloppgang|Solnedgang|Dra for å bevege deg gjennom dagen|Nymåne|Voksende månesigd|Første kvarter|Voksende måne|Fullmåne|Minkende måne|Siste kvarter|Minkende månesigd|Natt|Daggry|Morgen|Midt på dagen|Ettermiddag|Den gylne timen|Skumring|Den blå timen",
  nl: "Zonsopkomst|Zonsondergang|Sleep om door de dag te bewegen|Nieuwe maan|Wassende sikkel|Eerste kwartier|Wassende maan|Volle maan|Afnemende maan|Laatste kwartier|Afnemende sikkel|Nacht|Dageraad|Ochtend|Middag|Namiddag|Gouden uur|Schemering|Blauwe uur",
  pl: "Wschód słońca|Zachód słońca|Przeciągnij, aby przejść przez dzień|Nów|Przybywający sierp|Pierwsza kwadra|Przybywający księżyc|Pełnia|Ubywający księżyc|Ostatnia kwadra|Ubywający sierp|Noc|Świt|Poranek|Południe|Popołudnie|Złota godzina|Zmierzch|Niebieska godzina",
  pt: "Nascer do sol|Pôr do sol|Arraste para percorrer o dia|Lua nova|Lua crescente|Quarto crescente|Gibosa crescente|Lua cheia|Gibosa minguante|Quarto minguante|Lua minguante|Noite|Alvorada|Manhã|Meio-dia|Tarde|Hora dourada|Crepúsculo|Hora azul",
  ro: "Răsărit|Apus|Trage pentru a parcurge ziua|Lună nouă|Semilună în creștere|Primul pătrar|Lună în creștere|Lună plină|Lună în descreștere|Ultimul pătrar|Semilună în descreștere|Noapte|Zori|Dimineață|Amiază|După-amiază|Ora de aur|Amurg|Ora albastră",
  ru: "Восход|Закат|Потяните, чтобы пройти через день|Новолуние|Растущий серп|Первая четверть|Растущая луна|Полнолуние|Убывающая луна|Последняя четверть|Убывающий серп|Ночь|Рассвет|Утро|Полдень|День|Золотой час|Сумерки|Синий час",
  sv: "Soluppgång|Solnedgång|Dra för att röra dig genom dagen|Nymåne|Tilltagande månskära|Första kvarteret|Tilltagande måne|Fullmåne|Avtagande måne|Sista kvarteret|Avtagande månskära|Natt|Gryning|Morgon|Mitt på dagen|Eftermiddag|Gyllene timmen|Skymning|Blå timmen",
  th: "พระอาทิตย์ขึ้น|พระอาทิตย์ตก|ลากเพื่อเลื่อนผ่านทั้งวัน|เดือนมืด|จันทร์เสี้ยวข้างขึ้น|ขึ้นครึ่งดวง|ข้างขึ้นค่อนดวง|จันทร์เพ็ญ|ข้างแรมค่อนดวง|แรมครึ่งดวง|จันทร์เสี้ยวข้างแรม|กลางคืน|รุ่งสาง|เช้า|เที่ยงวัน|บ่าย|ชั่วโมงทอง|พลบค่ำ|ชั่วโมงสีน้ำเงิน",
  tr: "Gün doğumu|Gün batımı|Günde gezinmek için sürükleyin|Yeni ay|Büyüyen hilal|İlk dördün|Büyüyen ay|Dolunay|Küçülen ay|Son dördün|Küçülen hilal|Gece|Şafak|Sabah|Öğle|Öğleden sonra|Altın saat|Alacakaranlık|Mavi saat",
  vi: "Bình minh|Hoàng hôn|Kéo để đi qua một ngày|Trăng non|Trăng lưỡi liềm đầu tháng|Bán nguyệt đầu tháng|Trăng khuyết đầu tháng|Trăng tròn|Trăng khuyết cuối tháng|Bán nguyệt cuối tháng|Trăng lưỡi liềm cuối tháng|Đêm|Rạng đông|Buổi sáng|Giữa trưa|Buổi chiều|Giờ vàng|Chạng vạng|Giờ xanh",
  "zh-Hans": "日出|日落|拖动以穿行一天|新月|蛾眉月|上弦月|盈凸月|满月|亏凸月|下弦月|残月|夜晚|破晓|上午|正午|下午|黄金时刻|黄昏|蓝调时刻",
  "zh-Hant": "日出|日落|拖曳以穿行一天|新月|眉月|上弦月|盈凸月|滿月|虧凸月|下弦月|殘月|夜晚|破曉|上午|正午|下午|黃金時刻|黃昏|藍調時刻",
};

export const WORDS = Object.fromEntries(Object.entries(ROWS).map(([locale, row]) => [locale, Object.fromEntries(row.split("|").map((word, i) => [KEYS[i], word]))])) as { en: Words } & Record<string, Words>;

/** The phase's name for how far round its month the moon is (0..1): the four named moments last about a day and a half each. */
export function moonName(words: Words, age: number): string {
  const quarters = age * 4;
  if (Math.abs(quarters - Math.round(quarters)) < 0.11) return words[`moon${(Math.round(quarters) % 4) * 2}` as keyof Words];
  return words[`moon${Math.floor(quarters) * 2 + 1}` as keyof Words];
}

/** What this part of the day is called, from where the sun stands. */
export function phaseName(words: Words, sky: { alt: number; dawn: boolean; sun: { hour: number } }): string {
  const { alt, dawn } = sky;
  if (alt < -10) return words.night;
  if (dawn) return alt < -0.8 ? words.dawn : alt < 5 ? words.sunrise : Math.abs(sky.sun.hour) < 0.27 ? words.midday : words.morning;
  if (alt < -5) return words.blue;
  if (alt < -0.8) return words.dusk;
  if (alt < 1) return words.sunset;
  if (alt < 7) return words.golden;
  return Math.abs(sky.sun.hour) < 0.27 ? words.midday : words.afternoon;
}
