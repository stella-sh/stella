import { FIGURES } from "./data";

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

const FIGURE_ROWS: Record<string, string> = {
  en: FIGURES.map(([name]) => name).join("|"),
  ar: "الجبار|الدب الأكبر|الدب الأصغر|ذات الكرسي|الدجاجة|القيثارة|العقاب|الأسد|العقرب|القوس|التوأمان|الثور|الكلب الأكبر|الكلب الأصغر|ممسك الأعنة|العواء|الإكليل الشمالي|الفرس الأعظم|المرأة المسلسلة|حامل رأس الغول|الصليب الجنوبي|قنطورس|الغراب|الحمل|قيفاوس|الجاثي|الدلفين|المثلث الجنوبي|العذراء",
  cs: "Orion|Velká medvědice|Malá medvědice|Kasiopeja|Labuť|Lyra|Orel|Lev|Štír|Střelec|Blíženci|Býk|Velký pes|Malý pes|Vozka|Pastýř|Severní koruna|Pegas|Andromeda|Perseus|Jižní kříž|Kentaur|Havran|Beran|Cefeus|Herkules|Delfín|Jižní trojúhelník|Panna",
  da: "Orion|Store Bjørn|Lille Bjørn|Cassiopeia|Svanen|Lyren|Ørnen|Løven|Skorpionen|Skytten|Tvillingerne|Tyren|Store Hund|Lille Hund|Kusken|Bjørnevogteren|Nordlige Krone|Pegasus|Andromeda|Perseus|Sydkorset|Kentauren|Ravnen|Vædderen|Kefeus|Herkules|Delfinen|Sydlige Trekant|Jomfruen",
  de: "Orion|Großer Bär|Kleiner Bär|Kassiopeia|Schwan|Leier|Adler|Löwe|Skorpion|Schütze|Zwillinge|Stier|Großer Hund|Kleiner Hund|Fuhrmann|Bärenhüter|Nördliche Krone|Pegasus|Andromeda|Perseus|Kreuz des Südens|Zentaur|Rabe|Widder|Kepheus|Herkules|Delfin|Südliches Dreieck|Jungfrau",
  el: "Ωρίων|Μεγάλη Άρκτος|Μικρή Άρκτος|Κασσιόπη|Κύκνος|Λύρα|Αετός|Λέων|Σκορπιός|Τοξότης|Δίδυμοι|Ταύρος|Μεγάλος Κύων|Μικρός Κύων|Ηνίοχος|Βοώτης|Βόρειος Στέφανος|Πήγασος|Ανδρομέδα|Περσέας|Σταυρός του Νότου|Κένταυρος|Κόραξ|Κριός|Κηφέας|Ηρακλής|Δελφίνι|Νότιο Τρίγωνο|Παρθένος",
  es: "Orión|Osa Mayor|Osa Menor|Casiopea|Cisne|Lira|Águila|Leo|Escorpio|Sagitario|Géminis|Tauro|Can Mayor|Can Menor|Auriga|Boyero|Corona Boreal|Pegaso|Andrómeda|Perseo|Cruz del Sur|Centauro|Cuervo|Aries|Cefeo|Hércules|Delfín|Triángulo Austral|Virgo",
  fi: "Orion|Iso karhu|Pieni karhu|Kassiopeia|Joutsen|Lyyra|Kotka|Leijona|Skorpioni|Jousimies|Kaksoset|Härkä|Iso koira|Pieni koira|Ajomies|Karhunvartija|Pohjan kruunu|Pegasus|Andromeda|Perseus|Etelän risti|Kentauri|Korppi|Oinas|Kefeus|Herkules|Delfiini|Etelän kolmio|Neitsyt",
  fr: "Orion|Grande Ourse|Petite Ourse|Cassiopée|Cygne|Lyre|Aigle|Lion|Scorpion|Sagittaire|Gémeaux|Taureau|Grand Chien|Petit Chien|Cocher|Bouvier|Couronne boréale|Pégase|Andromède|Persée|Croix du Sud|Centaure|Corbeau|Bélier|Céphée|Hercule|Dauphin|Triangle austral|Vierge",
  he: "אוריון|הדובה הגדולה|הדובה הקטנה|קסיופאה|הברבור|הנבל|הנשר|אריה|עקרב|קשת|תאומים|שור|הכלב הגדול|הכלב הקטן|העגלון|רועה הדובים|הכתר הצפוני|פגסוס|אנדרומדה|פרסאוס|הצלב הדרומי|קנטאורוס|העורב|טלה|קפאוס|הרקולס|הדולפין|המשולש הדרומי|בתולה",
  hi: "मृग|सप्तर्षि|लघु सप्तर्षि|शर्मिष्ठा|हंस|वीणा|गरुड़|सिंह|वृश्चिक|धनु|मिथुन|वृषभ|बृहल्लुब्धक|लघुलुब्धक|प्रजापति|भूतेश|उत्तर किरीट|महाश्व|देवयानी|ययाति|त्रिशंकु|नरतुरंग|हस्त|मेष|वृषपर्वा|शौरी|श्रविष्ठा|दक्षिण त्रिकोण|कन्या",
  hu: "Orion|Nagy Medve|Kis Medve|Kassziopeia|Hattyú|Lant|Sas|Oroszlán|Skorpió|Nyilas|Ikrek|Bika|Nagy Kutya|Kis Kutya|Szekeres|Ökörhajcsár|Északi Korona|Pegazus|Androméda|Perszeusz|Dél Keresztje|Kentaur|Holló|Kos|Cepheus|Herkules|Delfin|Déli Háromszög|Szűz",
  id: "Orion|Ursa Mayor|Ursa Minor|Cassiopeia|Cygnus|Lyra|Aquila|Leo|Scorpius|Sagitarius|Gemini|Taurus|Canis Mayor|Canis Minor|Auriga|Bootes|Corona Borealis|Pegasus|Andromeda|Perseus|Salib Selatan|Centaurus|Corvus|Aries|Cepheus|Hercules|Delphinus|Triangulum Australe|Virgo",
  it: "Orione|Orsa Maggiore|Orsa Minore|Cassiopea|Cigno|Lira|Aquila|Leone|Scorpione|Sagittario|Gemelli|Toro|Cane Maggiore|Cane Minore|Auriga|Boote|Corona Boreale|Pegaso|Andromeda|Perseo|Croce del Sud|Centauro|Corvo|Ariete|Cefeo|Ercole|Delfino|Triangolo Australe|Vergine",
  ja: "オリオン座|おおぐま座|こぐま座|カシオペヤ座|はくちょう座|こと座|わし座|しし座|さそり座|いて座|ふたご座|おうし座|おおいぬ座|こいぬ座|ぎょしゃ座|うしかい座|かんむり座|ペガスス座|アンドロメダ座|ペルセウス座|みなみじゅうじ座|ケンタウルス座|からす座|おひつじ座|ケフェウス座|ヘルクレス座|いるか座|みなみのさんかく座|おとめ座",
  ko: "오리온자리|큰곰자리|작은곰자리|카시오페이아자리|백조자리|거문고자리|독수리자리|사자자리|전갈자리|궁수자리|쌍둥이자리|황소자리|큰개자리|작은개자리|마차부자리|목동자리|북쪽왕관자리|페가수스자리|안드로메다자리|페르세우스자리|남십자자리|센타우루스자리|까마귀자리|양자리|케페우스자리|헤르쿨레스자리|돌고래자리|남쪽삼각형자리|처녀자리",
  nb: "Orion|Store bjørn|Lille bjørn|Kassiopeia|Svanen|Lyren|Ørnen|Løven|Skorpionen|Skytten|Tvillingene|Tyren|Store hund|Lille hund|Kusken|Bjørnevokteren|Nordkronen|Pegasus|Andromeda|Perseus|Sydkorset|Kentauren|Ravnen|Væren|Kefeus|Herkules|Delfinen|Sydtriangelet|Jomfruen",
  nl: "Orion|Grote Beer|Kleine Beer|Cassiopeia|Zwaan|Lier|Arend|Leeuw|Schorpioen|Boogschutter|Tweelingen|Stier|Grote Hond|Kleine Hond|Voerman|Ossenhoeder|Noorderkroon|Pegasus|Andromeda|Perseus|Zuiderkruis|Centaur|Raaf|Ram|Cepheus|Hercules|Dolfijn|Zuiderdriehoek|Maagd",
  pl: "Orion|Wielka Niedźwiedzica|Mała Niedźwiedzica|Kasjopeja|Łabędź|Lutnia|Orzeł|Lew|Skorpion|Strzelec|Bliźnięta|Byk|Wielki Pies|Mały Pies|Woźnica|Wolarz|Korona Północna|Pegaz|Andromeda|Perseusz|Krzyż Południa|Centaur|Kruk|Baran|Cefeusz|Herkules|Delfin|Trójkąt Południowy|Panna",
  pt: "Órion|Ursa Maior|Ursa Menor|Cassiopeia|Cisne|Lira|Águia|Leão|Escorpião|Sagitário|Gêmeos|Touro|Cão Maior|Cão Menor|Cocheiro|Boieiro|Coroa Boreal|Pégaso|Andrômeda|Perseu|Cruzeiro do Sul|Centauro|Corvo|Áries|Cefeu|Hércules|Golfinho|Triângulo Austral|Virgem",
  ro: "Orion|Ursa Mare|Ursa Mică|Cassiopeia|Lebăda|Lira|Vulturul|Leul|Scorpionul|Săgetătorul|Gemenii|Taurul|Câinele Mare|Câinele Mic|Vizitiul|Boarul|Coroana Boreală|Pegas|Andromeda|Perseu|Crucea Sudului|Centaurul|Corbul|Berbecul|Cefeu|Hercule|Delfinul|Triunghiul Austral|Fecioara",
  ru: "Орион|Большая Медведица|Малая Медведица|Кассиопея|Лебедь|Лира|Орёл|Лев|Скорпион|Стрелец|Близнецы|Телец|Большой Пёс|Малый Пёс|Возничий|Волопас|Северная Корона|Пегас|Андромеда|Персей|Южный Крест|Центавр|Ворон|Овен|Цефей|Геркулес|Дельфин|Южный Треугольник|Дева",
  sv: "Orion|Stora björnen|Lilla björnen|Cassiopeja|Svanen|Lyran|Örnen|Lejonet|Skorpionen|Skytten|Tvillingarna|Oxen|Stora hunden|Lilla hunden|Kusken|Björnvaktaren|Norra kronan|Pegasus|Andromeda|Perseus|Södra korset|Kentauren|Korpen|Väduren|Kefeus|Herkules|Delfinen|Södra triangeln|Jungfrun",
  th: "กลุ่มดาวนายพราน|กลุ่มดาวหมีใหญ่|กลุ่มดาวหมีเล็ก|กลุ่มดาวแคสซิโอเปีย|กลุ่มดาวหงส์|กลุ่มดาวพิณ|กลุ่มดาวนกอินทรี|กลุ่มดาวสิงโต|กลุ่มดาวแมงป่อง|กลุ่มดาวคนยิงธนู|กลุ่มดาวคนคู่|กลุ่มดาววัว|กลุ่มดาวสุนัขใหญ่|กลุ่มดาวสุนัขเล็ก|กลุ่มดาวสารถี|กลุ่มดาวคนเลี้ยงสัตว์|กลุ่มดาวมงกุฎเหนือ|กลุ่มดาวม้าบิน|กลุ่มดาวแอนดรอมิดา|กลุ่มดาวเพอร์ซิอัส|กลุ่มดาวกางเขนใต้|กลุ่มดาวคนครึ่งม้า|กลุ่มดาวอีกา|กลุ่มดาวแกะ|กลุ่มดาวซีฟิอัส|กลุ่มดาวเฮอร์คิวลีส|กลุ่มดาวปลาโลมา|กลุ่มดาวสามเหลี่ยมใต้|กลุ่มดาวหญิงสาว",
  tr: "Avcı|Büyükayı|Küçükayı|Kraliçe|Kuğu|Çalgı|Kartal|Aslan|Akrep|Yay|İkizler|Boğa|Büyükköpek|Küçükköpek|Arabacı|Çoban|Kuzeytacı|Kanatlı At|Andromeda|Kahraman|Güneyhaçı|Erboğa|Karga|Koç|Kral|Herkül|Yunus|Güney Üçgeni|Başak",
  vi: "Lạp Hộ|Đại Hùng|Tiểu Hùng|Tiên Hậu|Thiên Nga|Thiên Cầm|Thiên Ưng|Sư Tử|Thiên Yết|Nhân Mã|Song Tử|Kim Ngưu|Đại Khuyển|Tiểu Khuyển|Ngự Phu|Mục Phu|Bắc Miện|Phi Mã|Tiên Nữ|Anh Tiên|Nam Thập Tự|Bán Nhân Mã|Ô Nha|Bạch Dương|Tiên Vương|Vũ Tiên|Hải Đồn|Nam Tam Giác|Xử Nữ",
  "zh-Hans": "猎户座|大熊座|小熊座|仙后座|天鹅座|天琴座|天鹰座|狮子座|天蝎座|人马座|双子座|金牛座|大犬座|小犬座|御夫座|牧夫座|北冕座|飞马座|仙女座|英仙座|南十字座|半人马座|乌鸦座|白羊座|仙王座|武仙座|海豚座|南三角座|室女座",
  "zh-Hant": "獵戶座|大熊座|小熊座|仙后座|天鵝座|天琴座|天鷹座|獅子座|天蠍座|人馬座|雙子座|金牛座|大犬座|小犬座|御夫座|牧夫座|北冕座|飛馬座|仙女座|英仙座|南十字座|半人馬座|烏鴉座|白羊座|仙王座|武仙座|海豚座|南三角座|室女座",
};

export const FIGURE_NAMES = Object.fromEntries(Object.entries(FIGURE_ROWS).map(([locale, row]) => [locale, Object.fromEntries(row.split("|").map((word, i) => [FIGURES[i]![0], word]))])) as { en: Record<string, string> } & Record<string, Record<string, string>>;

export function moonName(words: Words, age: number): string {
  const quarters = age * 4;
  if (Math.abs(quarters - Math.round(quarters)) < 0.11) return words[`moon${(Math.round(quarters) % 4) * 2}` as keyof Words];
  return words[`moon${Math.floor(quarters) * 2 + 1}` as keyof Words];
}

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
