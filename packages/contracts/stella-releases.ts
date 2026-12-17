import type { Locale } from "./locales.js";

export type StellaReleaseProduct = "Launcher" | "Mobile" | "Backend";

export type StellaReleaseNote =
  | string
  | { text: string; product?: StellaReleaseProduct; title?: string; demo?: string };

export type StellaReleaseDemo = {
  id: string;
  label: string;
};

export type StellaReleaseTranslation = {
  title?: string;
  summary?: string;
  highlights?: StellaReleaseNote[];
  more?: StellaReleaseNote[];
};

export type StellaRelease = {
  date: string;
  at?: string;
  release?: number;
  from?: string;
  title?: string;
  era?: string;
  summary?: string;
  tags?: string[];
  demos?: StellaReleaseDemo[];
  highlights?: StellaReleaseNote[];
  more?: StellaReleaseNote[];
  translations?: Partial<Record<Exclude<Locale, "en">, StellaReleaseTranslation>>;
};

export const releaseDemoUrl = (
  demo: StellaReleaseDemo,
  options: { origin?: string; theme?: "dark" | "light"; motion?: "reduce" | "full" } = {},
): string => {
  const origin = (options.origin ?? "https://stella.sh").replace(/\/+$/, "");
  const query = new URLSearchParams({ theme: options.theme ?? "dark" });
  if (options.motion) query.set("motion", options.motion);
  return `${origin}/whats-new/demos/${encodeURIComponent(demo.id)}.html?${query}`;
};

export const withPublishTimes = (
  releases: readonly StellaRelease[],
  times: Readonly<Record<string, string>> | null | undefined,
): readonly StellaRelease[] => {
  if (!times) return releases;
  let changed = false;
  const filled = releases.map((release) => {
    const at = release.at || release.from || release.release === undefined ? undefined : times[String(release.release)];
    if (!at || Number.isNaN(new Date(at).getTime())) return release;
    changed = true;
    return { ...release, at };
  });
  return changed ? filled : releases;
};

export const localizeRelease = (release: StellaRelease, locale: string): StellaRelease => {
  const translation = release.translations?.[locale as Exclude<Locale, "en">];
  if (!translation) return release;
  return {
    ...release,
    title: translation.title ?? release.title,
    summary: translation.summary ?? release.summary,
    highlights: translation.highlights ?? release.highlights,
    more: translation.more ?? release.more,
  };
};

export const releaseKey = (release: StellaRelease): string =>
  `${release.from ? `${release.from}..` : ""}${release.date}:${release.title ?? release.era ?? ""}`;

export const releaseAnchor = (release: StellaRelease): string => {
  const words = (release.title ?? release.era ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  const date = release.from ? `${release.from}-to-${release.date}` : release.date;
  return words ? `${date}-${words}` : date;
};

export const releaseHeadline = (release: StellaRelease): string =>
  release.title ?? release.era ?? release.date;

export const releaseSummary = (release: StellaRelease): string =>
  release.summary ?? noteText(release.highlights?.[0] ?? release.more?.[0] ?? releaseHeadline(release));

export const noteText = (note: StellaReleaseNote): string =>
  typeof note === "string" ? note : note.text;

export const noteProduct = (note: StellaReleaseNote): StellaReleaseProduct | null =>
  typeof note === "string" ? null : (note.product ?? null);

export const noteTitle = (note: StellaReleaseNote): string | null =>
  typeof note === "string" ? null : (note.title ?? null);

export type StellaReleaseFeature = { note: StellaReleaseNote; demo: StellaReleaseDemo };

export type StellaReleaseLayout = {
  gallery: StellaReleaseDemo[];
  features: StellaReleaseFeature[];
  highlights: StellaReleaseNote[];
  more: StellaReleaseNote[];
};

export const releaseLayout = (release: StellaRelease, options: { demos?: boolean } = {}): StellaReleaseLayout => {
  const highlights = release.highlights ?? [];
  const more = release.more ?? [];
  const byId = new Map<string, StellaReleaseDemo>();
  for (const demo of options.demos === false ? [] : (release.demos ?? [])) if (!byId.has(demo.id)) byId.set(demo.id, demo);
  const demos = [...byId.values()];
  if (demos.length === 0) return { gallery: [], features: [], highlights: [...highlights], more: [...more] };
  const claimed = new Set<string>();
  const features: StellaReleaseFeature[] = [];
  const split = (notes: readonly StellaReleaseNote[]) =>
    notes.filter((note) => {
      const id = typeof note === "string" ? undefined : note.demo;
      const demo = id === undefined || claimed.has(id) ? undefined : byId.get(id);
      if (!demo) return true;
      claimed.add(demo.id);
      features.push({ note, demo });
      return false;
    });
  const restHighlights = split(highlights);
  const restMore = split(more);
  return {
    gallery: demos.filter((demo) => !claimed.has(demo.id)),
    features,
    highlights: restHighlights,
    more: restMore,
  };
};

const utcDate = (iso: string) => {
  const [year = 1970, month = 1, day = 1] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
};

export const releaseDateLabel = (
  release: StellaRelease,
  locale = "en-US",
  month: "long" | "short" = "long",
  options: { time?: boolean; timeZone?: string } = {},
): string => {
  if (release.date.length === 7) {
    return new Intl.DateTimeFormat(locale, { month, year: "numeric", timeZone: "UTC" }).format(
      utcDate(release.date),
    );
  }
  const at = release.at && !release.from && options.time !== false ? new Date(release.at) : null;
  if (at && !Number.isNaN(at.getTime())) {
    return new Intl.DateTimeFormat(locale, {
      month,
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    }).format(at);
  }
  const format = new Intl.DateTimeFormat(locale, {
    month,
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  return release.from
    ? format.formatRange(utcDate(release.from), utcDate(release.date))
    : format.format(utcDate(release.date));
};

export type StellaReleaseDay = {
  key: string;
  releases: readonly StellaRelease[];
};

export const releaseDays = (releases: readonly StellaRelease[]): StellaReleaseDay[] => {
  const days: { key: string; releases: StellaRelease[] }[] = [];
  for (const release of releases) {
    const key = release.from ? `${release.from}..${release.date}` : release.date;
    const last = days.at(-1);
    if (last?.key === key) last.releases.push(release);
    else days.push({ key, releases: [release] });
  }
  return days;
};

export const releaseDayAnchor = (day: StellaReleaseDay): string => day.key.replace("..", "-to-");

export const releaseDayLabel = (day: StellaReleaseDay, locale = "en-US", month: "long" | "short" = "long"): string => {
  const first = day.releases[0];
  return first ? releaseDateLabel(first, locale, month, { time: false }) : day.key;
};

export const releaseTimeLabel = (
  release: StellaRelease,
  locale = "en-US",
  options: { timeZone?: string } = {},
): string | null => {
  if (!release.at || release.from || release.date.length === 7) return null;
  const at = new Date(release.at);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(at);
};

export const stellaReleases: readonly StellaRelease[] = [
  {
    date: "2026-12-17",
    release: 115,
    title: "A new Account menu",
    summary: "See all your AI accounts and choose where Stella works from the same menu.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Your accounts in one list", text: "The Account menu lists Stella alongside all your AI accounts. Pick a plan next to “Add” and a sign-in window opens." },
      { title: "Devices", text: "Open Devices in the Account menu to choose where Stella works, enable a computer or add a phone." },
    ],
    more: ["You’ll find Connectors on its own page in Settings.", "Pages and notes Stella links to now open on your other devices with their pictures, styles and clips.", "Saved Views now show pictures from Drive even when they're used as backgrounds.", "Live pages start updating again on their own after a brief server problem.", "Cloud tasks now save their files every five minutes as they work."],
    translations: {
      es: {
        title: "Un nuevo menú de la cuenta",
        summary: "Consulta todas tus cuentas de IA y elige dónde trabaja Stella desde el mismo menú.",
        highlights: [
          { title: "Todas tus cuentas en una lista", text: "El menú de la cuenta muestra Stella junto a todas tus cuentas de IA. Elige un plan junto a «Añadir» para iniciar sesión en una ventana aparte." },
          { title: "Dispositivos", text: "Abre Dispositivos en el menú de la cuenta para elegir dónde trabaja Stella, habilitar un ordenador o añadir un teléfono." },
        ],
        more: ["Conectores tiene su propia página en Ajustes.", "Las páginas y notas que enlaza Stella ahora se abren en tus otros dispositivos con sus imágenes, estilos y clips.", "Las Vistas guardadas ahora muestran las imágenes de Drive incluso cuando se usan como fondo.", "Las páginas en directo vuelven a actualizarse solas tras un fallo breve del servidor.", "Las tareas en la nube guardan sus archivos cada cinco minutos mientras trabajan."],
      },
      fr: {
        title: "Un nouveau menu du compte",
        summary: "Retrouvez tous vos comptes IA et choisissez où Stella travaille dans le même menu.",
        highlights: [
          { title: "Vos comptes dans une seule liste", text: "Le menu du compte affiche Stella aux côtés de tous vos comptes IA. Choisissez un forfait à côté d’« Ajouter » pour vous connecter dans une fenêtre distincte." },
          { title: "Appareils", text: "Ouvrez Appareils dans le menu du compte pour choisir où Stella travaille, activer un ordinateur ou ajouter un téléphone." },
        ],
        more: ["Connecteurs a désormais sa propre page dans les Paramètres.", "Sur vos autres appareils, les pages et les notes auxquelles Stella renvoie s’ouvrent avec leurs images, leur mise en forme et leurs clips.", "Les Vues enregistrées affichent les images de Drive même en arrière-plan.", "Les pages en direct se remettent à jour toutes seules après une brève panne du serveur.", "Les tâches dans le cloud enregistrent leurs fichiers toutes les cinq minutes pendant leur exécution."],
      },
      de: {
        title: "Ein neues Kontomenü",
        summary: "Sieh alle deine KI-Konten und wähle im selben Menü, wo Stella arbeitet.",
        highlights: [
          { title: "Alle Konten in einer Liste", text: "Im Kontomenü steht Stella neben all deinen KI-Konten. Wähle neben „Hinzufügen“ ein Abo, um dich in einem eigenen Fenster anzumelden." },
          { title: "Geräte", text: "Öffne „Geräte“ im Kontomenü, um auszuwählen, wo Stella arbeitet, einen Computer zu aktivieren oder ein Smartphone hinzuzufügen." },
        ],
        more: ["„Connectors“ hat jetzt eine eigene Seite in den Einstellungen.", "Von Stella verlinkte Seiten und Notizen öffnen sich auf deinen anderen Geräten mit Bildern, Formatierung und Clips.", "Gespeicherte Ansichten zeigen Bilder aus Drive jetzt auch als Hintergrund an.", "Live-Seiten aktualisieren sich nach einer kurzen Serverstörung wieder von selbst.", "Cloud-Aufgaben speichern ihre Dateien während der Arbeit alle fünf Minuten."],
      },
      it: {
        title: "Un nuovo menu dell’account",
        summary: "Vedi tutti i tuoi account IA e scegli dove lavora Stella dallo stesso menu.",
        highlights: [
          { title: "I tuoi account in un unico elenco", text: "Il menu dell’account mostra Stella insieme a tutti i tuoi account IA. Scegli un piano accanto ad «Aggiungi» per accedere in una finestra separata." },
          { title: "Dispositivi", text: "Apri Dispositivi nel menu dell’account per scegliere dove lavora Stella, abilitare un computer o aggiungere un telefono." },
        ],
        more: ["Connettori ora ha una pagina dedicata in Impostazioni.", "Le pagine e le note a cui Stella rimanda si aprono sugli altri dispositivi con immagini, stili e clip.", "Le Viste salvate mostrano le immagini di Drive anche quando sono usate come sfondo.", "Le pagine in tempo reale riprendono ad aggiornarsi da sole dopo un breve problema del server.", "Le attività nel cloud salvano i file ogni cinque minuti durante l’esecuzione."],
      },
      pt: {
        title: "Um novo menu da conta",
        summary: "Veja todas as suas contas de IA e escolha onde a Stella trabalha no mesmo menu.",
        highlights: [
          { title: "Suas contas em uma só lista", text: "O menu da conta mostra a Stella junto com todas as suas contas de IA. Escolha um plano ao lado de Adicionar para entrar em uma janela separada." },
          { title: "Dispositivos", text: "Abra Dispositivos no menu da conta para escolher onde a Stella trabalha, habilitar um computador ou adicionar um celular." },
        ],
        more: ["Conectores agora tem uma página própria em Configurações.", "As páginas e notas que a Stella envia por link agora abrem nos seus outros dispositivos com imagens, estilos e clipes.", "As Visualizações salvas agora mostram imagens do Drive até quando são usadas como plano de fundo.", "Após uma breve falha no servidor, as páginas ao vivo voltam a se atualizar sozinhas.", "As tarefas na nuvem salvam os arquivos a cada cinco minutos durante a execução."],
      },
      nl: {
        title: "Een nieuw accountmenu",
        summary: "Bekijk al je AI-accounts en kies waar Stella werkt vanuit hetzelfde menu.",
        highlights: [
          { title: "Je accounts in één lijst", text: "In het accountmenu staat Stella naast al je AI-accounts. Kies naast ‘Toevoegen’ een abonnement om in een apart venster in te loggen." },
          { title: "Apparaten", text: "Open Apparaten in het accountmenu om te kiezen waar Stella werkt, een computer in te schakelen of een telefoon toe te voegen." },
        ],
        more: ["Connectors heeft nu een eigen pagina in Instellingen.", "Pagina’s en notities waar Stella naar linkt openen op je andere apparaten met hun afbeeldingen, opmaak en clips.", "Opgeslagen Weergaven tonen nu ook afbeeldingen uit Drive die als achtergrond dienen.", "Na een korte serverstoring worden livepagina’s vanzelf weer bijgewerkt.", "Cloudtaken slaan hun bestanden tijdens het werk elke vijf minuten op."],
      },
      ru: {
        title: "Новое меню аккаунта",
        summary: "Все аккаунты ИИ и выбор места работы Stella теперь в одном меню.",
        highlights: [
          { title: "Все аккаунты в одном списке", text: "В меню аккаунта рядом со Stella видны все ваши аккаунты ИИ. Выберите тариф рядом с «Добавить», чтобы открыть отдельное окно входа." },
          { title: "Устройства", text: "Откройте «Устройства» в меню аккаунта, чтобы выбрать, где работает Stella, разрешить работу на компьютере или добавить телефон." },
        ],
        more: ["В разделе «Настройки» появилась отдельная страница «Коннекторы».", "Страницы и заметки по ссылкам от Stella теперь открываются на других устройствах вместе с изображениями, оформлением и роликами.", "В сохранённых Представлениях теперь видны даже фоновые изображения из Drive.", "После краткого сбоя сервера страницы с данными в реальном времени снова обновляются сами.", "Во время работы облачные задачи сохраняют файлы каждые пять минут."],
      },
      ja: {
        title: "新しいアカウントメニュー",
        summary: "すべての AI アカウントの確認も、Stella が作業する場所の選択も、ひとつのメニューでできます。",
        highlights: [
          { title: "アカウントを一覧で確認", text: "アカウントメニューに Stella とすべての AI アカウントが並びます。「追加」の横でプランを選ぶと、サインイン用のウィンドウが開きます。" },
          { title: "デバイス", text: "アカウントメニューの「デバイス」で、Stella が作業する場所を選んだり、パソコンでの作業を有効にしたり、スマートフォンを追加したりできます。" },
        ],
        more: ["「設定」に「コネクタ」専用のページができました。", "Stella がリンクしたページやメモを別のデバイスで開いても、画像や書式、クリップが表示されます。", "保存したビューで、背景に使われている Drive の画像も表示されるようになりました。", "サーバーに一時的な問題が起きても、リアルタイム表示のページは自動で更新を再開します。", "クラウドのタスクは作業中に 5 分ごとにファイルを保存します。"],
      },
      "zh-Hans": {
        title: "全新的账户菜单",
        summary: "在同一个菜单里查看所有 AI 账户，选择让 Stella 在哪里工作。",
        highlights: [
          { title: "所有账户一目了然", text: "账户菜单将 Stella 和你的所有 AI 账户列在一起。在“添加”旁选择套餐，就会打开单独的登录窗口。" },
          { title: "设备", text: "打开账户菜单中的“设备”，选择让 Stella 在哪里工作、启用一台电脑或添加手机。" },
        ],
        more: ["“设置”中现在有了单独的“连接器”页面。", "在其他设备上打开 Stella 链接的页面和笔记时，图片、样式和视频片段也会一起显示。", "保存的视图现在也能显示用作背景的 Drive 图片。", "服务器短暂出错后，实时页面会自动恢复更新。", "云端任务在运行期间每五分钟保存一次文件。"],
      },
      "zh-Hant": {
        title: "全新的帳戶選單",
        summary: "在同一個選單裡查看所有 AI 帳戶，選擇讓 Stella 在哪裡工作。",
        highlights: [
          { title: "所有帳戶一目了然", text: "帳戶選單會列出 Stella 和你所有的 AI 帳戶。在「新增」旁選擇方案，就會開啟獨立的登入視窗。" },
          { title: "裝置", text: "開啟帳戶選單中的「裝置」，選擇讓 Stella 在哪裡工作、啟用一台電腦或新增手機。" },
        ],
        more: ["「設定」裡現在有獨立的「連接器」頁面。", "在其他裝置上開啟 Stella 連結的頁面和筆記時，圖片、樣式和影片片段也會一起顯示。", "已儲存的檢視現在也能顯示用作背景的 Drive 圖片。", "伺服器短暫出錯後，即時頁面會自動恢復更新。", "雲端任務執行期間每五分鐘會儲存一次檔案。"],
      },
      ko: {
        title: "새로운 계정 메뉴",
        summary: "한 메뉴에서 모든 AI 계정을 확인하고 Stella가 작업할 곳을 선택하세요.",
        highlights: [
          { title: "모든 계정을 한 목록에서", text: "계정 메뉴에 Stella와 모든 AI 계정이 함께 표시돼요. ‘추가’ 옆에서 요금제를 선택하면 별도의 로그인 창이 열려요." },
          { title: "기기", text: "계정 메뉴에서 ‘기기’를 열어 Stella가 작업할 곳을 선택하거나 컴퓨터를 활성화하거나 휴대폰을 추가하세요." },
        ],
        more: ["설정에 커넥터 전용 페이지가 생겼어요.", "Stella가 링크한 페이지와 메모를 다른 기기에서 열어도 이미지, 스타일, 동영상 클립이 함께 표시돼요.", "저장한 뷰에서 배경으로 사용된 Drive 이미지도 볼 수 있어요.", "서버에 잠시 문제가 생겨도 실시간 페이지가 자동으로 업데이트를 재개해요.", "클라우드 작업은 진행 중에 5분마다 파일을 저장해요."],
      },
      pl: {
        title: "Nowe menu konta",
        summary: "Zobacz wszystkie konta AI i wybierz, gdzie pracuje Stella, w jednym menu.",
        highlights: [
          { title: "Wszystkie konta na jednej liście", text: "W menu konta obok Stelli znajdziesz wszystkie swoje konta AI. Wybierz plan obok „Dodaj”, aby otworzyć osobne okno logowania." },
          { title: "Urządzenia", text: "Otwórz „Urządzenia” w menu konta, aby wybrać, gdzie pracuje Stella, włączyć komputer do pracy lub dodać telefon." },
        ],
        more: ["W sekcji Ustawienia jest teraz osobna strona „Łączniki”.", "Strony i notatki z linków od Stelli otwierają się na innych urządzeniach wraz z obrazami, stylami i klipami.", "Zapisane Widoki wyświetlają teraz także obrazy z Drive użyte jako tło.", "Po krótkiej awarii serwera strony z danymi na żywo same wznawiają aktualizacje.", "Zadania w chmurze zapisują pliki co pięć minut podczas pracy."],
      },
      sv: {
        title: "En ny kontomeny",
        summary: "Se alla dina AI-konton och välj var Stella arbetar i samma meny.",
        highlights: [
          { title: "Alla konton i en lista", text: "Kontomenyn visar Stella tillsammans med alla dina AI-konton. Välj ett abonnemang bredvid Lägg till så öppnas ett separat inloggningsfönster." },
          { title: "Enheter", text: "Öppna Enheter i kontomenyn för att välja var Stella arbetar, aktivera en dator eller lägga till en telefon." },
        ],
        more: ["Anslutningar har nu en egen sida i Inställningar.", "Sidor och anteckningar som Stella länkar till öppnas nu med bilder, formatering och klipp på dina andra enheter.", "Sparade Vyer visar nu bilder från Drive även när de används som bakgrund.", "Livesidor börjar uppdateras av sig själva igen efter ett kort serverfel.", "Molnuppgifter sparar sina filer var femte minut medan de körs."],
      },
      nb: {
        title: "En ny kontomeny",
        summary: "Se alle AI-kontoene dine og velg hvor Stella jobber i samme meny.",
        highlights: [
          { title: "Alle kontoene i én liste", text: "Kontomenyen viser Stella sammen med alle AI-kontoene dine. Velg et abonnement ved siden av Legg til for å åpne et eget innloggingsvindu." },
          { title: "Enheter", text: "Åpne Enheter i kontomenyen for å velge hvor Stella jobber, aktivere en datamaskin eller legge til en telefon." },
        ],
        more: ["Tilkoblinger har fått en egen side i Innstillinger.", "Sider og notater Stella lenker til, åpnes nå med bilder, formatering og klipp på de andre enhetene dine.", "Lagrede Visninger viser nå bilder fra Drive også når de brukes som bakgrunn.", "Sider med sanntidsdata begynner å oppdatere seg selv igjen etter en kort serverfeil.", "Skyoppgaver lagrer filene sine hvert femte minutt mens de kjører."],
      },
      da: {
        title: "En ny kontomenu",
        summary: "Se alle dine AI-konti, og vælg, hvor Stella arbejder, i samme menu.",
        highlights: [
          { title: "Alle dine konti på én liste", text: "Kontomenuen viser Stella sammen med alle dine AI-konti. Vælg et abonnement ud for Tilføj for at åbne et separat loginvindue." },
          { title: "Enheder", text: "Åbn Enheder i kontomenuen for at vælge, hvor Stella arbejder, aktivere en computer eller tilføje en telefon." },
        ],
        more: ["Forbindelser har fået sin egen side i Indstillinger.", "Sider og noter, som Stella linker til, åbner nu med billeder, formatering og klip på dine andre enheder.", "Gemte Visninger viser nu også billeder fra Drive, når de bruges som baggrund.", "Sider med livedata begynder selv at opdatere igen efter en kort serverfejl.", "Opgaver i skyen gemmer deres filer hvert femte minut, mens de kører."],
      },
      fi: {
        title: "Uusi tilivalikko",
        summary: "Näet kaikki tekoälytilisi ja voit valita Stellan työskentelypaikan samasta valikosta.",
        highlights: [
          { title: "Kaikki tilit samassa luettelossa", text: "Tilivalikossa näet Stellan ja kaikki tekoälytilisi. Valitse tilaus Lisää-kohdan vierestä, niin kirjautumisikkuna avautuu." },
          { title: "Laitteet", text: "Avaa tilivalikosta Laitteet, niin voit valita Stellan työskentelypaikan, ottaa tietokoneen käyttöön tai lisätä puhelimen." },
        ],
        more: ["Asetukset-osiossa on nyt oma Liitännät-sivu.", "Stellan linkittämät sivut ja muistiinpanot avautuvat muilla laitteillasi kuvineen, tyyleineen ja videoleikkeineen.", "Tallennetut Näkymät näyttävät nyt myös taustakuvina käytetyt Driven kuvat.", "Reaaliaikaiset sivut alkavat taas päivittyä itsestään lyhyen palvelinhäiriön jälkeen.", "Pilvitehtävät tallentavat tiedostonsa viiden minuutin välein työn aikana."],
      },
      cs: {
        title: "Nová nabídka účtu",
        summary: "V jedné nabídce uvidíte všechny účty AI a vyberete, kde má Stella pracovat.",
        highlights: [
          { title: "Všechny účty v jednom seznamu", text: "V nabídce účtu najdete vedle Stelly všechny své účty AI. Vyberte tarif vedle položky Přidat a otevře se samostatné přihlašovací okno." },
          { title: "Zařízení", text: "V nabídce účtu otevřete Zařízení a vyberte, kde má Stella pracovat, povolte počítač nebo přidejte telefon." },
        ],
        more: ["V části Nastavení mají teď Konektory vlastní stránku.", "Stránky a poznámky z odkazů od Stelly se na dalších zařízeních otevřou i s obrázky, styly a klipy.", "Uložená Zobrazení teď ukazují i obrázky z Drive použité jako pozadí.", "Po krátkém výpadku serveru se stránky s živými daty začnou samy znovu aktualizovat.", "Úkoly v cloudu během práce ukládají soubory každých pět minut."],
      },
      el: {
        title: "Νέο μενού λογαριασμού",
        summary: "Δες όλους τους λογαριασμούς AI και διάλεξε πού δουλεύει η Stella από το ίδιο μενού.",
        highlights: [
          { title: "Οι λογαριασμοί σου σε μία λίστα", text: "Στο μενού λογαριασμού θα βρεις τη Stella μαζί με όλους τους λογαριασμούς AI. Διάλεξε πρόγραμμα δίπλα στην «Προσθήκη» για να ανοίξει ξεχωριστό παράθυρο σύνδεσης." },
          { title: "Συσκευές", text: "Άνοιξε τις «Συσκευές» στο μενού λογαριασμού για να διαλέξεις πού δουλεύει η Stella, να ενεργοποιήσεις έναν υπολογιστή ή να προσθέσεις ένα τηλέφωνο." },
        ],
        more: ["Οι «Συνδέσεις» έχουν πλέον δική τους σελίδα στις Ρυθμίσεις.", "Οι σελίδες και οι σημειώσεις από συνδέσμους της Stella ανοίγουν στις άλλες συσκευές σου με τις εικόνες, τη μορφοποίηση και τα κλιπ τους.", "Οι αποθηκευμένες Προβολές εμφανίζουν τώρα και εικόνες από το Drive που χρησιμοποιούνται ως φόντο.", "Μετά από σύντομο πρόβλημα στον διακομιστή, οι σελίδες με ζωντανά δεδομένα αρχίζουν πάλι να ενημερώνονται αυτόματα.", "Οι εργασίες στο cloud αποθηκεύουν τα αρχεία τους κάθε πέντε λεπτά όσο εκτελούνται."],
      },
      tr: {
        title: "Yeni hesap menüsü",
        summary: "Tüm yapay zekâ hesaplarınızı görün ve Stella’nın nerede çalışacağını aynı menüden seçin.",
        highlights: [
          { title: "Tüm hesaplarınız tek listede", text: "Hesap menüsünde Stella ve tüm yapay zekâ hesaplarınız bir arada görünür. Ekle’nin yanından bir plan seçtiğinizde ayrı bir oturum açma penceresi açılır." },
          { title: "Cihazlar", text: "Stella’nın nerede çalışacağını seçmek, bir bilgisayarı etkinleştirmek veya telefon eklemek için hesap menüsünden Cihazlar bölümünü açın." },
        ],
        more: ["Ayarlar içinde artık Bağlayıcılar için ayrı bir sayfa var.", "Stella’nın bağlantı verdiği sayfalar ve notlar diğer cihazlarınızda resimleri, biçimleri ve klipleriyle birlikte açılır.", "Kayıtlı Görünümlerde artık arka plan olarak kullanılan Drive resimleri de görünür.", "Kısa bir sunucu sorununun ardından canlı sayfalar kendiliğinden güncellenmeye devam eder.", "Bulut görevleri çalışırken dosyalarını beş dakikada bir kaydeder."],
      },
      ro: {
        title: "Un nou meniu al contului",
        summary: "Vezi toate conturile AI și alege unde lucrează Stella din același meniu.",
        highlights: [
          { title: "Conturile tale într-o singură listă", text: "Meniul contului afișează Stella alături de toate conturile tale AI. Alege un abonament lângă „Adaugă” și se deschide o fereastră separată de conectare." },
          { title: "Dispozitive", text: "Deschide Dispozitive din meniul contului pentru a alege unde lucrează Stella, a activa un computer sau a adăuga un telefon." },
        ],
        more: ["Conectori are acum o pagină proprie în Setări.", "Paginile și notițele din linkurile trimise de Stella se deschid pe celelalte dispozitive cu imagini, stiluri și clipuri.", "Vizualizările salvate afișează acum și imaginile din Drive folosite ca fundal.", "Paginile cu date în timp real reîncep să se actualizeze singure după o scurtă problemă la server.", "Sarcinile din cloud își salvează fișierele la fiecare cinci minute în timpul lucrului."],
      },
      hu: {
        title: "Új fiókmenü",
        summary: "Egy menüben láthatod az összes AI-fiókodat, és kiválaszthatod, hol dolgozzon Stella.",
        highlights: [
          { title: "Minden fiókod egy listán", text: "A fiókmenüben Stella mellett az összes AI-fiókod megjelenik. Válassz csomagot a Hozzáadás mellett, és külön ablakban jelentkezhetsz be." },
          { title: "Eszközök", text: "A fiókmenü Eszközök oldalán kiválaszthatod, hol dolgozzon Stella, engedélyezhetsz egy számítógépet, vagy hozzáadhatsz egy telefont." },
        ],
        more: ["Az Összekötők külön oldalt kapott a Beállítások között.", "A Stella által linkelt oldalak és jegyzetek a többi eszközödön is a képekkel, formázással és klipekkel együtt nyílnak meg.", "A mentett Nézetek most már a háttérként használt Drive-képeket is megjelenítik.", "Rövid szerverhiba után az élő adatokkal működő oldalak maguktól újra frissülnek.", "A felhőben futó feladatok munka közben ötpercenként mentik a fájljaikat."],
      },
      ar: {
        title: "قائمة حساب جديدة",
        summary: "اطّلع على كل حسابات الذكاء الاصطناعي واختر أين تعمل Stella من القائمة نفسها.",
        highlights: [
          { title: "حساباتك في قائمة واحدة", text: "تعرض قائمة الحساب Stella إلى جانب كل حسابات الذكاء الاصطناعي. اختر خطة بجانب «إضافة» لتفتح نافذة منفصلة لتسجيل الدخول." },
          { title: "الأجهزة", text: "افتح «الأجهزة» من قائمة الحساب لاختيار مكان عمل Stella أو تفعيل كمبيوتر أو إضافة هاتف." },
        ],
        more: ["أصبحت لـ«الموصلات» صفحة خاصة في «الإعدادات».", "تُفتح الصفحات والملاحظات التي ترسل Stella روابطها على أجهزتك الأخرى بصورها وتنسيقاتها ومقاطعها.", "تعرض العروض المحفوظة الآن صور Drive حتى عند استخدامها كخلفيات.", "تستأنف الصفحات المباشرة تحديث محتواها تلقائيًا بعد أي عطل قصير في الخادم.", "تحفظ المهام السحابية ملفاتها كل خمس دقائق أثناء العمل."],
      },
      hi: {
        title: "नया खाता मेनू",
        summary: "एक ही मेनू में अपने सभी AI खाते देखें और चुनें कि Stella कहाँ काम करे।",
        highlights: [
          { title: "आपके सभी खाते एक सूची में", text: "खाता मेनू में Stella के साथ आपके सभी AI खाते दिखते हैं। “जोड़ें” के बगल में कोई प्लान चुनें और साइन इन करने के लिए अलग विंडो खुलेगी।" },
          { title: "डिवाइस", text: "खाता मेनू में “डिवाइस” खोलकर चुनें कि Stella कहाँ काम करे, किसी कंप्यूटर को काम के लिए चालू करें या फ़ोन जोड़ें।" },
        ],
        more: ["अब “सेटिंग्स” में “कनेक्टर” का अलग पेज है।", "Stella जिन पेज और नोट के लिंक देती है, वे अब आपके दूसरे डिवाइस पर तस्वीरों, फ़ॉर्मैटिंग और क्लिप के साथ खुलते हैं।", "सेव किए गए व्यू में अब Drive की वे तस्वीरें भी दिखती हैं जो बैकग्राउंड में लगी हैं।", "सर्वर में थोड़ी देर की दिक्कत के बाद लाइव पेज अपने आप फिर से अपडेट होने लगते हैं।", "क्लाउड में चल रहे काम के दौरान हर पाँच मिनट में फ़ाइलें सेव होती हैं।"],
      },
      id: {
        title: "Menu akun baru",
        summary: "Lihat semua akun AI Anda dan pilih tempat Stella bekerja dari menu yang sama.",
        highlights: [
          { title: "Semua akun dalam satu daftar", text: "Menu akun menampilkan Stella bersama semua akun AI Anda. Pilih paket di sebelah Tambah untuk membuka jendela masuk terpisah." },
          { title: "Perangkat", text: "Buka Perangkat di menu akun untuk memilih tempat Stella bekerja, mengaktifkan komputer, atau menambahkan ponsel." },
        ],
        more: ["Konektor kini memiliki halaman sendiri di Pengaturan.", "Halaman dan catatan dari tautan Stella kini terbuka di perangkat lain lengkap dengan gambar, format, dan klipnya.", "Tampilan tersimpan kini juga menampilkan gambar dari Drive yang digunakan sebagai latar belakang.", "Halaman dengan data langsung kembali diperbarui secara otomatis setelah gangguan singkat pada server.", "Tugas di cloud menyimpan file setiap lima menit selama berjalan."],
      },
      vi: {
        title: "Menu tài khoản mới",
        summary: "Xem tất cả tài khoản AI và chọn nơi Stella làm việc ngay trong cùng một menu.",
        highlights: [
          { title: "Các tài khoản trong một danh sách", text: "Menu tài khoản hiển thị Stella cùng tất cả tài khoản AI của bạn. Chọn một gói bên cạnh Thêm để mở cửa sổ đăng nhập riêng." },
          { title: "Thiết bị", text: "Mở Thiết bị trong menu tài khoản để chọn nơi Stella làm việc, bật một máy tính cho Stella sử dụng hoặc thêm điện thoại." },
        ],
        more: ["Trình kết nối nay có trang riêng trong Cài đặt.", "Các trang và ghi chú từ liên kết Stella gửi nay mở trên thiết bị khác với đầy đủ hình ảnh, định dạng và đoạn phim.", "Chế độ xem đã lưu nay hiển thị cả ảnh từ Drive dùng làm nền.", "Các trang hiển thị dữ liệu trực tiếp tự cập nhật trở lại sau khi máy chủ gặp sự cố ngắn.", "Các tác vụ trên đám mây lưu tệp năm phút một lần trong khi chạy."],
      },
      th: {
        title: "เมนูบัญชีใหม่",
        summary: "ดูบัญชี AI ทั้งหมดและเลือกให้ Stella ทำงานที่ไหนได้ในเมนูเดียว",
        highlights: [
          { title: "ทุกบัญชีในรายการเดียว", text: "เมนูบัญชีแสดง Stella พร้อมบัญชี AI ทั้งหมดของคุณ เลือกแพ็กเกจข้าง “เพิ่ม” เพื่อเปิดหน้าต่างลงชื่อเข้าใช้แยกต่างหาก" },
          { title: "อุปกรณ์", text: "เปิด “อุปกรณ์” ในเมนูบัญชีเพื่อเลือกให้ Stella ทำงานที่ไหน เปิดใช้งานคอมพิวเตอร์ หรือเพิ่มโทรศัพท์" },
        ],
        more: ["ตอนนี้ “ตัวเชื่อมต่อ” มีหน้าเฉพาะใน “การตั้งค่า” แล้ว", "หน้าและโน้ตจากลิงก์ที่ Stella ส่งให้จะเปิดบนอุปกรณ์อื่นของคุณพร้อมรูปภาพ รูปแบบ และคลิป", "มุมมองที่บันทึกไว้จะแสดงรูปภาพจาก Drive ที่ใช้เป็นพื้นหลังด้วย", "หน้าที่แสดงข้อมูลสดจะกลับมาอัปเดตเองหลังจากเซิร์ฟเวอร์มีปัญหาชั่วครู่", "งานบนคลาวด์จะบันทึกไฟล์ทุกห้านาทีระหว่างทำงาน"],
      },
      he: {
        title: "תפריט חשבון חדש",
        summary: "אפשר לראות את כל חשבונות ה־AI ולבחור איפה Stella תעבוד מאותו תפריט.",
        highlights: [
          { title: "כל החשבונות ברשימה אחת", text: "בתפריט החשבון מופיעים Stella וכל חשבונות ה־AI שלך. בחירת מינוי ליד ״הוספה״ פותחת חלון כניסה נפרד." },
          { title: "מכשירים", text: "בתפריט החשבון, ב״מכשירים״, אפשר לבחור איפה Stella תעבוד, לאפשר עבודה במחשב או להוסיף טלפון." },
        ],
        more: ["ל״מחברים״ יש עכשיו עמוד משלו ב״הגדרות״.", "דפים ופתקים ש־Stella שולחת אליהם קישורים נפתחים במכשירים האחרים שלך עם התמונות, העיצוב והסרטונים.", "תצוגות שמורות מציגות עכשיו גם תמונות מ־Drive שמשמשות כרקע.", "דפים עם נתונים בזמן אמת חוזרים להתעדכן מעצמם אחרי תקלה קצרה בשרת.", "משימות בענן שומרות את הקבצים שלהן כל חמש דקות בזמן העבודה."],
      },
    },
  },
  {
    date: "2026-12-16",
    release: 114,
    at: "2026-12-16T23:37:50.000Z",
    title: "Your files on every computer",
    summary: "Open a file Stella links to on another computer, play videos right in a View, and let Stella update while tasks are running.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Open files on another computer", text: "If Stella links to a file in a reply or a View, you can open it on your other computers too. No need to copy it to Drive yourself." },
      { title: "Pictures, audio and video in Views", text: "See pictures from Drive and play audio and video without leaving the View." },
      { title: "Automatic updates", text: "When you step away from Stella, updates now go in by themselves even if tasks are still running." },
    ],
    more: ["In Files, you can clear the copies Stella makes for links without deleting the originals.", "If a reply stalls or your message gets no answer, Stella now says so instead of waiting.", "The working mark in chat keeps moving until Stella finishes.", "A long chat opens at the newest message even on a slow connection.", "As you dictate a long message, the message box scrolls with your words unless you scroll back up.", "When you pick an option in a reply, your choice stays marked on every device.", "If a cloud task can't save its files, Stella keeps them and tries again."],
    translations: {
      es: {
        title: "Tus archivos en todos tus ordenadores",
        summary: "Abre en otro ordenador los archivos que enlaza Stella, reproduce vídeos en una Vista y deja que Stella se actualice mientras hay tareas en marcha.",
        highlights: [
          { title: "Abre archivos en otro ordenador", text: "Si Stella incluye un enlace a un archivo en una respuesta o una Vista, también puedes abrirlo en tus otros ordenadores. No hace falta que lo copies a Drive." },
          { title: "Imágenes, audio y vídeo en las Vistas", text: "Mira imágenes de Drive y reproduce audio y vídeo sin salir de la Vista." },
          { title: "Actualizaciones automáticas", text: "Cuando dejas de usar Stella un rato, las actualizaciones se instalan solas aunque haya tareas en marcha." },
        ],
        more: ["En Archivos puedes borrar las copias que Stella crea para los enlaces sin eliminar los originales.", "Si una respuesta se atasca o tu mensaje se queda sin respuesta, Stella te avisa en vez de seguir esperando.", "El indicador de actividad del chat sigue moviéndose hasta que Stella termina.", "Los chats largos se abren en el último mensaje incluso con una conexión lenta.", "Al dictar un mensaje largo, el cuadro de texto se desplaza al ritmo de tus palabras, salvo que te desplaces hacia arriba.", "Si eliges una opción en una respuesta, queda marcada en todos tus dispositivos.", "Si una tarea en la nube no puede guardar sus archivos, Stella los conserva y vuelve a intentarlo."],
      },
      fr: {
        title: "Vos fichiers sur tous vos ordinateurs",
        summary: "Ouvrez sur un autre ordinateur les fichiers liés par Stella, regardez des vidéos dans une Vue et laissez Stella se mettre à jour pendant les tâches.",
        highlights: [
          { title: "Ouvrir un fichier sur un autre ordinateur", text: "Si Stella ajoute un lien vers un fichier dans une réponse ou une Vue, vous pouvez aussi l’ouvrir sur vos autres ordinateurs. Inutile de le copier vous-même sur Drive." },
          { title: "Images, son et vidéo dans les Vues", text: "Affichez les images de Drive et lisez des fichiers audio et vidéo sans quitter la Vue." },
          { title: "Mises à jour automatiques", text: "Quand vous laissez Stella de côté, les mises à jour s’installent toutes seules, même si des tâches sont en cours." },
        ],
        more: ["Dans Fichiers, vous pouvez effacer les copies que Stella crée pour les liens sans supprimer les originaux.", "Si une réponse se bloque ou si votre message reste sans réponse, Stella vous prévient au lieu d’attendre.", "L’indicateur d’activité du chat reste animé jusqu’à ce que Stella ait terminé.", "Même avec une connexion lente, une longue conversation s’ouvre sur le dernier message.", "Quand vous dictez un long message, la zone de saisie défile au fil de vos mots, sauf si vous remontez dans le texte.", "L’option que vous choisissez dans une réponse reste cochée sur tous vos appareils.", "Si une tâche dans le cloud ne peut pas enregistrer ses fichiers, Stella les conserve et réessaie."],
      },
      de: {
        title: "Deine Dateien auf jedem Computer",
        summary: "Öffne von Stella verlinkte Dateien auf einem anderen Computer, spiele Videos direkt in einer Ansicht ab und lass Stella auch bei laufenden Aufgaben Updates installieren.",
        highlights: [
          { title: "Dateien auf einem anderen Computer öffnen", text: "Verlinkt Stella in einer Antwort oder Ansicht eine Datei, kannst du sie auch auf deinen anderen Computern öffnen. Du musst sie nicht selbst in Drive kopieren." },
          { title: "Bilder, Audio und Video in Ansichten", text: "Sieh dir Bilder aus Drive an und spiele Audio und Videos ab, ohne die Ansicht zu verlassen." },
          { title: "Automatische Updates", text: "Wenn du Stella eine Weile nicht benutzt, werden Updates von selbst installiert, auch wenn noch Aufgaben laufen." },
        ],
        more: ["Unter „Dateien“ kannst du die Kopien löschen, die Stella für Links erstellt, ohne die Originale zu löschen.", "Wenn eine Antwort hängen bleibt oder deine Nachricht unbeantwortet bleibt, sagt Stella dir Bescheid, statt weiter zu warten.", "Die Aktivitätsanzeige im Chat bewegt sich, bis Stella fertig ist.", "Auch bei einer langsamen Verbindung öffnet sich ein langer Chat bei der neuesten Nachricht.", "Beim Diktieren einer langen Nachricht scrollt das Eingabefeld mit, es sei denn, du scrollst nach oben.", "Wählst du in einer Antwort eine Option aus, bleibt sie auf allen Geräten markiert.", "Kann eine Cloud-Aufgabe ihre Dateien nicht speichern, behält Stella sie und versucht es erneut."],
      },
      it: {
        title: "I tuoi file su ogni computer",
        summary: "Apri su un altro computer i file a cui Stella rimanda, guarda i video direttamente in una Vista e lascia che Stella si aggiorni mentre le attività sono in corso.",
        highlights: [
          { title: "Apri i file su un altro computer", text: "Se Stella inserisce un link a un file in una risposta o in una Vista, puoi aprirlo anche sugli altri tuoi computer. Non serve copiarlo su Drive." },
          { title: "Immagini, audio e video nelle Viste", text: "Guarda le immagini di Drive e riproduci audio e video senza uscire dalla Vista." },
          { title: "Aggiornamenti automatici", text: "Quando smetti di usare Stella per un po’, gli aggiornamenti si installano da soli anche se ci sono attività in corso." },
        ],
        more: ["In File puoi eliminare le copie che Stella crea per i link senza cancellare gli originali.", "Se una risposta si blocca o un messaggio resta senza risposta, Stella ti avvisa invece di aspettare.", "L’indicatore di attività nella chat continua a muoversi finché Stella non ha finito.", "Anche con una connessione lenta, le chat lunghe si aprono sull’ultimo messaggio.", "Quando detti un messaggio lungo, il testo scorre man mano che parli, a meno che non torni verso l’alto.", "Se scegli un’opzione in una risposta, resta selezionata su tutti i dispositivi.", "Se un’attività nel cloud non riesce a salvare i file, Stella li conserva e riprova."],
      },
      pt: {
        title: "Seus arquivos em todos os computadores",
        summary: "Abra em outro computador os arquivos que a Stella envia por link, assista a vídeos em uma Visualização e deixe a Stella se atualizar enquanto as tarefas estão em andamento.",
        highlights: [
          { title: "Abra arquivos em outro computador", text: "Se a Stella incluir um link para um arquivo em uma resposta ou Visualização, você também poderá abri-lo nos seus outros computadores. Não é preciso copiá-lo para o Drive." },
          { title: "Imagens, áudio e vídeo nas Visualizações", text: "Veja imagens do Drive e reproduza áudio e vídeo sem sair da Visualização." },
          { title: "Atualizações automáticas", text: "Quando você para de usar a Stella por um tempo, as atualizações são instaladas automaticamente, mesmo com tarefas em andamento." },
        ],
        more: ["Em Arquivos, você pode apagar as cópias que a Stella cria para os links sem excluir os originais.", "Se uma resposta travar ou sua mensagem ficar sem resposta, a Stella avisa em vez de continuar esperando.", "O indicador de atividade no chat continua se mexendo até a Stella terminar.", "Mesmo com uma conexão lenta, as conversas longas abrem na mensagem mais recente.", "Ao ditar uma mensagem longa, a caixa de texto acompanha sua fala, a menos que você role para cima.", "Quando você escolhe uma opção em uma resposta, ela fica marcada em todos os dispositivos.", "Se uma tarefa na nuvem não conseguir salvar os arquivos, a Stella os mantém e tenta de novo."],
      },
      nl: {
        title: "Je bestanden op elke computer",
        summary: "Open bestanden waar Stella naar linkt op een andere computer, speel video’s af in een Weergave en laat Stella updates installeren terwijl er taken lopen.",
        highlights: [
          { title: "Bestanden openen op een andere computer", text: "Zet Stella een link naar een bestand in een antwoord of Weergave? Dan kun je het ook op je andere computers openen. Je hoeft het niet zelf naar Drive te kopiëren." },
          { title: "Afbeeldingen, audio en video in Weergaven", text: "Bekijk afbeeldingen uit Drive en speel audio en video af zonder de Weergave te verlaten." },
          { title: "Automatische updates", text: "Als je Stella even niet gebruikt, worden updates vanzelf geïnstalleerd, ook als er nog taken lopen." },
        ],
        more: ["In Bestanden kun je de kopieën die Stella voor links maakt wissen zonder de originelen te verwijderen.", "Als een antwoord blijft hangen of je bericht onbeantwoord blijft, laat Stella het je weten in plaats van te wachten.", "De activiteitsindicator in de chat blijft bewegen tot Stella klaar is.", "Ook bij een trage verbinding opent een lange chat bij het nieuwste bericht.", "Als je een lang bericht dicteert, scrolt het tekstvak met je woorden mee, tenzij je zelf omhoog scrolt.", "Kies je een optie in een antwoord, dan blijft die op al je apparaten gemarkeerd.", "Als een cloudtaak de bestanden niet kan opslaan, bewaart Stella ze en probeert het opnieuw."],
      },
      ru: {
        title: "Ваши файлы на любом компьютере",
        summary: "Открывайте файлы по ссылкам от Stella на другом компьютере, смотрите видео прямо в Представлении и обновляйте Stella, пока задачи выполняются.",
        highlights: [
          { title: "Открывайте файлы на другом компьютере", text: "Если Stella добавит ссылку на файл в ответ или Представление, вы сможете открыть его и на других своих компьютерах. Копировать файл в Drive вручную не нужно." },
          { title: "Изображения, аудио и видео в Представлениях", text: "Смотрите изображения из Drive, слушайте аудио и смотрите видео, не выходя из Представления." },
          { title: "Автоматические обновления", text: "Когда вы на время отвлекаетесь от Stella, обновления устанавливаются сами, даже если задачи ещё выполняются." },
        ],
        more: ["В разделе «Файлы» можно удалить копии, которые Stella создаёт для ссылок, не затронув оригиналы.", "Если ответ завис или сообщение осталось без ответа, Stella сообщит об этом, а не будет ждать дальше.", "Индикатор в чате движется, пока Stella не закончит работу.", "Даже при медленном соединении длинный чат открывается на последнем сообщении.", "Когда вы диктуете длинное сообщение, текст прокручивается вслед за вашими словами, если только вы не прокрутите его вверх.", "Выбранный в ответе вариант остаётся отмеченным на всех устройствах.", "Если облачной задаче не удаётся сохранить файлы, Stella оставляет их у себя и повторяет попытку."],
      },
      ja: {
        title: "どのパソコンでも自分のファイルを",
        summary: "Stella がリンクしたファイルを別のパソコンで開いたり、ビューで動画を再生したりできます。タスクの実行中も Stella は自動で更新されます。",
        highlights: [
          { title: "別のパソコンでファイルを開く", text: "Stella が返信やビューに載せたリンクから、ほかのパソコンでもファイルを開けます。自分で Drive にコピーする必要はありません。" },
          { title: "ビューで画像・音声・動画を楽しむ", text: "ビューを開いたまま、Drive の画像を見たり、音声や動画を再生したりできます。" },
          { title: "自動更新", text: "Stella をしばらく操作しないと、タスクの実行中でも更新が自動で適用されます。" },
        ],
        more: ["「ファイル」では、元のファイルを残したまま、Stella がリンク用に作ったコピーを削除できます。", "返信が途中で止まったり、メッセージに返事がなかったりすると、Stella は待ち続けずにそのことをお知らせします。", "チャットの作業中マークが、Stella の作業が終わるまで動き続けます。", "通信が遅くても、長いチャットは最新のメッセージの位置で開きます。", "長いメッセージを音声で入力すると、話すのに合わせて入力欄がスクロールします。自分で上にスクロールすると止まります。", "返信の中で選んだ項目は、どのデバイスでも選択されたままになります。", "クラウドのタスクでファイルを保存できなかった場合、Stella はファイルを保持してもう一度保存を試みます。"],
      },
      "zh-Hans": {
        title: "在每台电脑上打开你的文件",
        summary: "在另一台电脑上打开 Stella 链接的文件，直接在视图里播放视频，还能让 Stella 在任务运行时自动更新。",
        highlights: [
          { title: "在另一台电脑上打开文件", text: "如果 Stella 在回复或视图中放了文件链接，你也可以在自己的其他电脑上打开文件，不必自己复制到 Drive。" },
          { title: "视图里的图片、音频和视频", text: "不用离开视图，就能查看 Drive 中的图片，播放音频和视频。" },
          { title: "自动更新", text: "当你暂时不使用 Stella 时，即使还有任务在运行，更新也会自动安装。" },
        ],
        more: ["在“文件”中，你可以清除 Stella 为链接创建的副本，不会删掉原件。", "如果回复卡住了，或你的消息没有得到回复，Stella 会告诉你，而不是一直等下去。", "聊天中的工作指示图标会一直动到 Stella 完成工作。", "即使网速很慢，打开很长的聊天时也会直接显示最新消息。", "语音输入长消息时，输入框会跟着你说的话滚动，除非你手动向上滚动。", "在回复中选定一个选项后，所有设备上都会保留选中标记。", "如果云端任务无法保存文件，Stella 会保留文件并再次尝试。"],
      },
      "zh-Hant": {
        title: "在每台電腦上開啟你的檔案",
        summary: "在另一台電腦上開啟 Stella 連結的檔案，直接在檢視中播放影片，還能讓 Stella 在任務執行時自動更新。",
        highlights: [
          { title: "在另一台電腦上開啟檔案", text: "如果 Stella 在回覆或檢視中附上檔案連結，你也能在自己的其他電腦上開啟檔案，不必自己複製到 Drive。" },
          { title: "檢視中的圖片、音訊和影片", text: "不用離開檢視，就能查看 Drive 中的圖片，播放音訊和影片。" },
          { title: "自動更新", text: "當你暫時不使用 Stella 時，即使還有任務在執行，更新也會自動安裝。" },
        ],
        more: ["在「檔案」中，你可以清除 Stella 為連結建立的副本，不會刪除原始檔案。", "如果回覆卡住，或你的訊息沒有得到回覆，Stella 會告訴你，不再一直等下去。", "聊天中的工作指示圖示會持續動到 Stella 完成工作為止。", "即使網路很慢，開啟很長的對話時也會直接顯示最新訊息。", "用語音輸入長訊息時，輸入框會隨著你說的話捲動，除非你手動往上捲動。", "在回覆中選定一個選項後，所有裝置都會保留選取標記。", "如果雲端任務無法儲存檔案，Stella 會保留檔案並再次嘗試。"],
      },
      ko: {
        title: "어느 컴퓨터에서나 내 파일 열기",
        summary: "Stella가 링크한 파일을 다른 컴퓨터에서 열고, 뷰에서 바로 동영상을 재생하세요. 작업이 진행 중이어도 Stella가 자동으로 업데이트됩니다.",
        highlights: [
          { title: "다른 컴퓨터에서 파일 열기", text: "Stella가 답변이나 뷰에 파일 링크를 넣으면 다른 컴퓨터에서도 파일을 열 수 있어요. 직접 Drive에 복사할 필요가 없어요." },
          { title: "뷰에서 사진, 오디오, 동영상 보기", text: "뷰를 벗어나지 않고 Drive의 사진을 보고 오디오와 동영상을 재생할 수 있어요." },
          { title: "자동 업데이트", text: "Stella를 잠시 사용하지 않으면 작업이 진행 중이어도 업데이트가 자동으로 설치돼요." },
        ],
        more: ["파일에서 원본은 그대로 두고 Stella가 링크용으로 만든 사본만 삭제할 수 있어요.", "답변이 멈추거나 메시지에 답이 오지 않으면 Stella가 계속 기다리는 대신 알려 줘요.", "채팅의 작업 중 표시가 Stella가 일을 마칠 때까지 계속 움직여요.", "연결이 느려도 긴 채팅을 열면 최신 메시지가 바로 보여요.", "긴 메시지를 받아쓰기로 입력할 때 직접 위로 스크롤하지 않는 한 말하는 내용에 맞춰 입력창이 스크롤돼요.", "답변에서 선택한 항목은 모든 기기에서 선택된 상태로 유지돼요.", "클라우드 작업에서 파일을 저장하지 못하면 Stella가 파일을 보관하고 다시 시도해요."],
      },
      pl: {
        title: "Twoje pliki na każdym komputerze",
        summary: "Otwieraj pliki z linków od Stelli na innym komputerze, oglądaj filmy w Widoku i pozwól Stelli aktualizować się w trakcie zadań.",
        highlights: [
          { title: "Otwieraj pliki na innym komputerze", text: "Jeśli Stella doda link do pliku w odpowiedzi lub Widoku, otworzysz go też na innych swoich komputerach. Nie musisz samodzielnie kopiować pliku do Drive." },
          { title: "Obrazy, dźwięk i wideo w Widokach", text: "Oglądaj obrazy z Drive i odtwarzaj dźwięk oraz filmy bez wychodzenia z Widoku." },
          { title: "Automatyczne aktualizacje", text: "Gdy przez chwilę nie korzystasz ze Stelli, aktualizacje instalują się same, nawet jeśli zadania nadal trwają." },
        ],
        more: ["W sekcji Pliki możesz usunąć kopie tworzone przez Stellę na potrzeby linków, nie usuwając oryginałów.", "Jeśli odpowiedź utknie lub wiadomość pozostanie bez odpowiedzi, Stella da Ci znać, zamiast dalej czekać.", "Wskaźnik pracy na czacie porusza się, dopóki Stella nie skończy.", "Nawet przy wolnym połączeniu długi czat otwiera się na najnowszej wiadomości.", "Gdy dyktujesz długą wiadomość, pole tekstowe przewija się w miarę mówienia, chyba że przewiniesz je w górę.", "Opcja wybrana w odpowiedzi pozostaje zaznaczona na wszystkich urządzeniach.", "Jeśli zadanie w chmurze nie może zapisać plików, Stella zachowuje je i próbuje ponownie."],
      },
      sv: {
        title: "Dina filer på alla datorer",
        summary: "Öppna filer som Stella länkar till på en annan dator, spela upp videor direkt i en Vy och låt Stella uppdateras medan uppgifter körs.",
        highlights: [
          { title: "Öppna filer på en annan dator", text: "Om Stella länkar till en fil i ett svar eller en Vy kan du öppna den på dina andra datorer också. Du behöver inte kopiera den till Drive själv." },
          { title: "Bilder, ljud och video i Vyer", text: "Se bilder från Drive och spela upp ljud och video utan att lämna Vyn." },
          { title: "Automatiska uppdateringar", text: "När du tar en paus från Stella installeras uppdateringar av sig själva även om uppgifter fortfarande körs." },
        ],
        more: ["I Filer kan du ta bort kopiorna som Stella skapar för länkar utan att radera originalen.", "Om ett svar fastnar eller ditt meddelande blir utan svar säger Stella till i stället för att vänta.", "Aktivitetsindikatorn i chatten fortsätter att röra sig tills Stella är klar.", "Även med en långsam anslutning öppnas en lång chatt vid det senaste meddelandet.", "När du dikterar ett långt meddelande rullar textfältet med medan du pratar, om du inte själv rullar uppåt.", "När du väljer ett alternativ i ett svar förblir det markerat på alla enheter.", "Om en molnuppgift inte kan spara sina filer behåller Stella dem och försöker igen."],
      },
      nb: {
        title: "Filene dine på alle datamaskiner",
        summary: "Åpne filer Stella lenker til på en annen datamaskin, spill av videoer rett i en Visning og la Stella oppdatere seg mens oppgaver kjører.",
        highlights: [
          { title: "Åpne filer på en annen datamaskin", text: "Hvis Stella lenker til en fil i et svar eller en Visning, kan du også åpne den på de andre datamaskinene dine. Du trenger ikke kopiere den til Drive selv." },
          { title: "Bilder, lyd og video i Visninger", text: "Se bilder fra Drive og spill av lyd og video uten å forlate Visningen." },
          { title: "Automatiske oppdateringer", text: "Når du tar en pause fra Stella, installeres oppdateringer automatisk selv om oppgaver fortsatt kjører." },
        ],
        more: ["I Filer kan du fjerne kopiene Stella lager til lenker uten å slette originalene.", "Hvis et svar stopper opp eller meldingen din blir stående ubesvart, sier Stella fra i stedet for å vente.", "Aktivitetsindikatoren i chatten fortsetter å bevege seg til Stella er ferdig.", "Selv med treg forbindelse åpnes en lang chat på den nyeste meldingen.", "Når du dikterer en lang melding, ruller tekstfeltet i takt med det du sier, med mindre du ruller opp selv.", "Når du velger et alternativ i et svar, forblir det merket på alle enhetene dine.", "Hvis en skyoppgave ikke får lagret filene sine, beholder Stella dem og prøver igjen."],
      },
      da: {
        title: "Dine filer på alle computere",
        summary: "Åbn filer, som Stella linker til, på en anden computer, afspil videoer direkte i en Visning, og lad Stella opdatere, mens opgaver kører.",
        highlights: [
          { title: "Åbn filer på en anden computer", text: "Hvis Stella linker til en fil i et svar eller en Visning, kan du også åbne den på dine andre computere. Du behøver ikke selv kopiere den til Drive." },
          { title: "Billeder, lyd og video i Visninger", text: "Se billeder fra Drive, og afspil lyd og video uden at forlade Visningen." },
          { title: "Automatiske opdateringer", text: "Når du holder en pause fra Stella, installeres opdateringer af sig selv, selvom der stadig kører opgaver." },
        ],
        more: ["I Filer kan du fjerne de kopier, Stella laver til links, uden at slette originalerne.", "Hvis et svar går i stå, eller din besked ikke får et svar, siger Stella til i stedet for at vente.", "Aktivitetsindikatoren i chatten bevæger sig, indtil Stella er færdig.", "Selv med en langsom forbindelse åbner en lang chat ved den nyeste besked.", "Når du dikterer en lang besked, ruller tekstfeltet i takt med dine ord, medmindre du selv ruller op.", "Når du vælger en mulighed i et svar, forbliver den markeret på alle dine enheder.", "Hvis en opgave i skyen ikke kan gemme sine filer, beholder Stella dem og prøver igen."],
      },
      fi: {
        title: "Tiedostosi kaikilla tietokoneillasi",
        summary: "Avaa Stellan linkittämä tiedosto toisella tietokoneella, katso videoita suoraan Näkymässä ja anna Stellan päivittyä tehtävien aikana.",
        highlights: [
          { title: "Avaa tiedostoja toisella tietokoneella", text: "Jos Stella lisää tiedostolinkin vastaukseen tai Näkymään, voit avata tiedoston myös muilla tietokoneillasi. Sinun ei tarvitse kopioida sitä itse Driveen." },
          { title: "Kuvat, ääni ja videot Näkymissä", text: "Katsele Driven kuvia ja toista ääntä ja videoita poistumatta Näkymästä." },
          { title: "Automaattiset päivitykset", text: "Kun pidät tauon Stellan käytöstä, päivitykset asentuvat itsestään, vaikka tehtäviä olisi vielä käynnissä." },
        ],
        more: ["Tiedostot-osiossa voit poistaa Stellan linkkejä varten tekemät kopiot poistamatta alkuperäisiä tiedostoja.", "Jos vastaus jumittuu tai viestisi jää ilman vastausta, Stella ilmoittaa siitä eikä jää odottamaan.", "Keskustelun työskentelymerkki liikkuu, kunnes Stella on valmis.", "Pitkä keskustelu avautuu uusimman viestin kohdalta myös hitaalla yhteydellä.", "Kun sanelet pitkää viestiä, tekstikenttä vierii puheesi tahdissa, ellet itse vieritä ylöspäin.", "Vastauksesta valitsemasi vaihtoehto pysyy merkittynä kaikilla laitteillasi.", "Jos pilvitehtävä ei pysty tallentamaan tiedostojaan, Stella säilyttää ne ja yrittää uudelleen."],
      },
      cs: {
        title: "Vaše soubory na každém počítači",
        summary: "Otevřete soubor z odkazu od Stelly na jiném počítači, přehrávejte videa přímo v Zobrazení a nechte Stellu aktualizovat i během práce na úkolech.",
        highlights: [
          { title: "Otevírejte soubory na jiném počítači", text: "Pokud Stella vloží odkaz na soubor do odpovědi nebo Zobrazení, můžete soubor otevřít i na svých dalších počítačích. Nemusíte ho sami kopírovat do Drive." },
          { title: "Obrázky, zvuk a video v Zobrazeních", text: "Prohlížejte si obrázky z Drive a přehrávejte zvuk a video přímo v Zobrazení." },
          { title: "Automatické aktualizace", text: "Když Stellu chvíli nepoužíváte, aktualizace se nainstalují samy, i když ještě běží úkoly." },
        ],
        more: ["V části Soubory můžete odstranit kopie, které Stella vytváří pro odkazy, aniž byste smazali originály.", "Když se odpověď zasekne nebo vaše zpráva zůstane bez odpovědi, Stella vám dá vědět, místo aby dál čekala.", "Ukazatel aktivity v chatu se pohybuje, dokud Stella práci nedokončí.", "I při pomalém připojení se dlouhý chat otevře u nejnovější zprávy.", "Když diktujete dlouhou zprávu, textové pole se posouvá podle toho, jak mluvíte, pokud sami neposunete text nahoru.", "Možnost vybraná v odpovědi zůstane označená na všech zařízeních.", "Když se úkolu v cloudu nepodaří uložit soubory, Stella je uchová a zkusí to znovu."],
      },
      el: {
        title: "Τα αρχεία σου σε κάθε υπολογιστή",
        summary: "Άνοιξε αρχεία από συνδέσμους της Stella σε άλλον υπολογιστή, δες βίντεο σε μια Προβολή και άφησε τη Stella να ενημερώνεται ενώ εκτελούνται εργασίες.",
        highlights: [
          { title: "Άνοιξε αρχεία σε άλλον υπολογιστή", text: "Αν η Stella βάλει σύνδεσμο προς ένα αρχείο σε απάντηση ή Προβολή, μπορείς να το ανοίξεις και στους άλλους υπολογιστές σου. Δεν χρειάζεται να το αντιγράψεις στο Drive." },
          { title: "Εικόνες, ήχος και βίντεο στις Προβολές", text: "Δες εικόνες από το Drive και παίξε αρχεία ήχου και βίντεο χωρίς να φύγεις από την Προβολή." },
          { title: "Αυτόματες ενημερώσεις", text: "Όταν σταματάς για λίγο να χρησιμοποιείς τη Stella, οι ενημερώσεις εγκαθίστανται αυτόματα, ακόμα κι αν εκτελούνται εργασίες." },
        ],
        more: ["Στα Αρχεία μπορείς να διαγράψεις τα αντίγραφα που φτιάχνει η Stella για τους συνδέσμους χωρίς να διαγράψεις τα πρωτότυπα.", "Αν μια απάντηση κολλήσει ή το μήνυμά σου μείνει αναπάντητο, η Stella σε ενημερώνει αντί να περιμένει.", "Η ένδειξη δραστηριότητας στη συνομιλία συνεχίζει να κινείται μέχρι να τελειώσει η Stella.", "Ακόμα και με αργή σύνδεση, μια μεγάλη συνομιλία ανοίγει στο πιο πρόσφατο μήνυμα.", "Όταν υπαγορεύεις ένα μεγάλο μήνυμα, το πεδίο κειμένου κυλά όσο μιλάς, εκτός αν κάνεις κύλιση προς τα πάνω.", "Η επιλογή που κάνεις σε μια απάντηση παραμένει σημειωμένη σε όλες τις συσκευές σου.", "Αν μια εργασία στο cloud δεν μπορεί να αποθηκεύσει τα αρχεία της, η Stella τα κρατά και δοκιμάζει ξανά."],
      },
      tr: {
        title: "Dosyalarınız her bilgisayarda",
        summary: "Stella’nın bağlantı verdiği dosyaları başka bir bilgisayarda açın, videoları doğrudan Görünüm içinde oynatın ve görevler sürerken Stella’nın güncellenmesine izin verin.",
        highlights: [
          { title: "Dosyaları başka bir bilgisayarda açın", text: "Stella bir yanıta veya Görünüme dosya bağlantısı eklediğinde dosyayı diğer bilgisayarlarınızda da açabilirsiniz. Drive’a kendiniz kopyalamanız gerekmez." },
          { title: "Görünümlerde resim, ses ve video", text: "Görünümden ayrılmadan Drive’daki resimlere bakın, ses ve video dosyalarını oynatın." },
          { title: "Otomatik güncellemeler", text: "Stella’yı kullanmaya ara verdiğinizde görevler hâlâ sürse bile güncellemeler kendiliğinden yüklenir." },
        ],
        more: ["Dosyalar bölümünde, Stella’nın bağlantılar için oluşturduğu kopyaları asıl dosyaları silmeden kaldırabilirsiniz.", "Bir yanıt takılırsa veya mesajınız yanıtsız kalırsa Stella beklemek yerine size haber verir.", "Sohbetteki çalışma göstergesi Stella işini bitirene kadar hareket eder.", "Bağlantı yavaş olsa bile uzun sohbetler en yeni mesajdan açılır.", "Sesle uzun bir mesaj yazarken siz yukarı kaydırmadıkça mesaj kutusu konuşmanızı takip eder.", "Bir yanıtta seçtiğiniz seçenek tüm cihazlarınızda işaretli kalır.", "Buluttaki bir görev dosyalarını kaydedemezse Stella dosyaları saklar ve tekrar dener."],
      },
      ro: {
        title: "Fișierele tale pe orice computer",
        summary: "Deschide pe alt computer fișierele către care Stella trimite linkuri, redă videoclipuri direct într-o Vizualizare și lasă Stella să se actualizeze în timp ce rulează sarcini.",
        highlights: [
          { title: "Deschide fișiere pe alt computer", text: "Dacă Stella include un link către un fișier într-un răspuns sau într-o Vizualizare, îl poți deschide și pe celelalte computere ale tale. Nu trebuie să-l copiezi tu în Drive." },
          { title: "Imagini, sunet și video în Vizualizări", text: "Vezi imagini din Drive și redă fișiere audio și video fără să ieși din Vizualizare." },
          { title: "Actualizări automate", text: "Când iei o pauză de la Stella, actualizările se instalează singure chiar dacă încă rulează sarcini." },
        ],
        more: ["În Fișiere poți șterge copiile create de Stella pentru linkuri fără să ștergi originalele.", "Dacă un răspuns se blochează sau mesajul tău rămâne fără răspuns, Stella te anunță în loc să mai aștepte.", "Indicatorul de activitate din chat se mișcă până când Stella termină.", "Chiar și cu o conexiune lentă, o conversație lungă se deschide la cel mai recent mesaj.", "Când dictezi un mesaj lung, textul se derulează pe măsură ce vorbești, dacă nu derulezi tu în sus.", "Opțiunea aleasă într-un răspuns rămâne bifată pe toate dispozitivele tale.", "Dacă o sarcină din cloud nu își poate salva fișierele, Stella le păstrează și încearcă din nou."],
      },
      hu: {
        title: "A fájljaid minden számítógépeden",
        summary: "Nyisd meg a Stella által belinkelt fájlokat másik gépen, játssz le videókat közvetlenül a Nézetben, és hagyd, hogy Stella futó feladatok mellett is frissüljön.",
        highlights: [
          { title: "Fájlok megnyitása másik gépen", text: "Ha Stella egy fájlra mutató linket tesz egy válaszba vagy Nézetbe, a többi gépeden is megnyithatod a fájlt. Nem kell magadnak a Drive-ra másolnod." },
          { title: "Képek, hang és videó a Nézetekben", text: "A Nézetből való kilépés nélkül megnézheted a Drive-on tárolt képeket, és lejátszhatsz hangfájlokat és videókat." },
          { title: "Automatikus frissítések", text: "Ha egy ideig nem használod Stellát, a frissítések maguktól települnek, akkor is, ha még futnak feladatok." },
        ],
        more: ["A Fájlok között az eredeti fájlok törlése nélkül eltávolíthatod a Stella által a linkekhez készített másolatokat.", "Ha egy válasz elakad, vagy az üzeneted válasz nélkül marad, Stella várakozás helyett szól.", "A csevegésben a munka jelzője addig mozog, amíg Stella végez.", "A hosszú beszélgetések lassú kapcsolat esetén is a legújabb üzenetnél nyílnak meg.", "Ha hosszú üzenetet diktálsz, a szövegmező követi a szavaidat, hacsak nem görgetsz feljebb.", "A válaszban kiválasztott lehetőség minden eszközödön bejelölve marad.", "Ha egy felhőben futó feladat nem tudja menteni a fájljait, Stella megőrzi őket, és újra próbálkozik."],
      },
      ar: {
        title: "ملفاتك على كل أجهزة الكمبيوتر",
        summary: "افتح الملفات التي تضع Stella روابطها على جهاز كمبيوتر آخر، وشاهد الفيديو مباشرةً في أي عرض، واسمح بتحديث Stella تلقائيًا أثناء تنفيذ المهام.",
        highlights: [
          { title: "فتح الملفات على كمبيوتر آخر", text: "إذا أضافت Stella رابطًا لملف في رد أو عرض، يمكنك فتحه على أجهزة الكمبيوتر الأخرى أيضًا. لا حاجة لنسخه بنفسك إلى Drive." },
          { title: "الصور والصوت والفيديو في العروض", text: "شاهد صورك من Drive وشغّل الصوت والفيديو من دون مغادرة العرض." },
          { title: "التحديثات التلقائية", text: "عندما تتوقف عن استخدام Stella لبعض الوقت، تُثبَّت التحديثات تلقائيًا حتى لو كانت هناك مهام قيد التنفيذ." },
        ],
        more: ["في «الملفات»، يمكنك حذف النسخ التي تنشئها Stella للروابط من دون حذف الملفات الأصلية.", "إذا تعثّر الرد أو بقيت رسالتك بلا إجابة، تخبرك Stella بذلك بدلًا من الانتظار.", "يظل مؤشر العمل في المحادثة متحركًا إلى أن تنتهي Stella.", "تُفتح المحادثات الطويلة عند أحدث رسالة حتى لو كان الاتصال بطيئًا.", "عند إملاء رسالة طويلة، يتحرك النص في مربع الرسالة مع كلامك ما لم تمرّر إلى أعلى.", "عندما تختار أحد الخيارات في رد، يظل اختيارك محددًا على جميع أجهزتك.", "إذا تعذّر على مهمة سحابية حفظ ملفاتها، تحتفظ بها Stella وتحاول مجددًا."],
      },
      hi: {
        title: "हर कंप्यूटर पर आपकी फ़ाइलें",
        summary: "Stella के दिए लिंक से दूसरे कंप्यूटर पर फ़ाइल खोलें, सीधे व्यू में वीडियो चलाएँ और काम चलते हुए भी Stella को अपडेट होने दें।",
        highlights: [
          { title: "दूसरे कंप्यूटर पर फ़ाइलें खोलें", text: "अगर Stella किसी जवाब या व्यू में किसी फ़ाइल का लिंक देती है, तो आप उसे अपने दूसरे कंप्यूटरों पर भी खोल सकते हैं। आपको खुद उसे Drive में कॉपी करने की ज़रूरत नहीं है।" },
          { title: "व्यू में तस्वीरें, ऑडियो और वीडियो", text: "व्यू से बाहर जाए बिना Drive की तस्वीरें देखें और ऑडियो और वीडियो चलाएँ।" },
          { title: "अपने आप अपडेट", text: "जब आप कुछ देर के लिए Stella का इस्तेमाल बंद करते हैं, तो काम जारी रहने पर भी अपडेट अपने आप इंस्टॉल हो जाते हैं।" },
        ],
        more: ["“फ़ाइलें” में आप मूल फ़ाइलें मिटाए बिना वे कॉपी हटा सकते हैं जो Stella लिंक के लिए बनाती है।", "अगर जवाब अटक जाए या आपके मैसेज का कोई जवाब न आए, तो Stella इंतज़ार करने के बजाय आपको बता देती है।", "चैट में काम जारी होने का निशान तब तक हिलता रहता है जब तक Stella का काम पूरा नहीं हो जाता।", "कनेक्शन धीमा हो तब भी लंबी चैट सबसे नए मैसेज पर खुलती है।", "जब आप बोलकर लंबा मैसेज लिखते हैं, तो मैसेज बॉक्स आपके शब्दों के साथ स्क्रॉल होता रहता है, जब तक कि आप खुद ऊपर स्क्रॉल न करें।", "जवाब में आप जो विकल्प चुनते हैं, वह आपके सभी डिवाइस पर चुना हुआ दिखता है।", "अगर क्लाउड में चल रहा कोई काम अपनी फ़ाइलें सेव नहीं कर पाता, तो Stella उन्हें रखती है और फिर से कोशिश करती है।"],
      },
      id: {
        title: "File Anda di setiap komputer",
        summary: "Buka file dari tautan Stella di komputer lain, putar video langsung di Tampilan, dan biarkan Stella memperbarui diri saat tugas berjalan.",
        highlights: [
          { title: "Buka file di komputer lain", text: "Jika Stella menyertakan tautan file dalam balasan atau Tampilan, Anda juga bisa membukanya di komputer Anda yang lain. Anda tidak perlu menyalinnya sendiri ke Drive." },
          { title: "Gambar, audio, dan video di Tampilan", text: "Lihat gambar dari Drive serta putar audio dan video tanpa meninggalkan Tampilan." },
          { title: "Pembaruan otomatis", text: "Saat Anda berhenti menggunakan Stella sejenak, pembaruan terpasang otomatis meski tugas masih berjalan." },
        ],
        more: ["Di File, Anda bisa menghapus salinan yang dibuat Stella untuk tautan tanpa menghapus file asli.", "Jika balasan terhenti atau pesan Anda tidak dijawab, Stella akan memberi tahu Anda alih-alih terus menunggu.", "Penanda aktivitas di obrolan terus bergerak hingga Stella selesai bekerja.", "Obrolan panjang terbuka di pesan terbaru meski koneksi lambat.", "Saat Anda mendiktekan pesan panjang, kotak pesan bergulir mengikuti ucapan Anda kecuali jika Anda menggulir ke atas.", "Opsi yang Anda pilih dalam balasan tetap ditandai di semua perangkat Anda.", "Jika tugas di cloud gagal menyimpan file, Stella mempertahankan file tersebut dan mencoba lagi."],
      },
      vi: {
        title: "Tệp của bạn trên mọi máy tính",
        summary: "Mở tệp từ liên kết Stella gửi trên máy tính khác, phát video ngay trong Chế độ xem và để Stella cập nhật khi các tác vụ vẫn đang chạy.",
        highlights: [
          { title: "Mở tệp trên máy tính khác", text: "Nếu Stella chèn liên kết đến một tệp trong câu trả lời hoặc Chế độ xem, bạn cũng có thể mở tệp đó trên các máy tính khác của mình. Bạn không cần tự sao chép tệp vào Drive." },
          { title: "Hình ảnh, âm thanh và video trong Chế độ xem", text: "Xem ảnh từ Drive, phát âm thanh và video mà không cần rời Chế độ xem." },
          { title: "Tự động cập nhật", text: "Khi bạn tạm ngừng dùng Stella, các bản cập nhật sẽ tự cài đặt dù vẫn có tác vụ đang chạy." },
        ],
        more: ["Trong mục Tệp, bạn có thể xóa các bản sao mà Stella tạo cho liên kết mà không xóa tệp gốc.", "Nếu câu trả lời bị gián đoạn hoặc tin nhắn của bạn không có hồi âm, Stella sẽ báo cho bạn thay vì tiếp tục chờ.", "Biểu tượng đang làm việc trong cuộc trò chuyện liên tục chuyển động cho đến khi Stella làm xong.", "Ngay cả khi kết nối chậm, cuộc trò chuyện dài vẫn mở ở tin nhắn mới nhất.", "Khi bạn đọc một tin nhắn dài để nhập bằng giọng nói, ô tin nhắn sẽ cuộn theo lời bạn nói trừ khi bạn cuộn lên.", "Khi bạn chọn một phương án trong câu trả lời, lựa chọn đó vẫn được đánh dấu trên mọi thiết bị.", "Nếu một tác vụ trên đám mây không lưu được tệp, Stella sẽ giữ lại các tệp đó và thử lại."],
      },
      th: {
        title: "ไฟล์ของคุณบนคอมพิวเตอร์ทุกเครื่อง",
        summary: "เปิดไฟล์จากลิงก์ที่ Stella ส่งให้บนคอมพิวเตอร์อีกเครื่อง เล่นวิดีโอในมุมมองได้เลย และให้ Stella อัปเดตขณะที่งานยังดำเนินอยู่",
        highlights: [
          { title: "เปิดไฟล์บนคอมพิวเตอร์อีกเครื่อง", text: "หาก Stella ใส่ลิงก์ไฟล์ไว้ในคำตอบหรือมุมมอง คุณก็เปิดไฟล์นั้นบนคอมพิวเตอร์เครื่องอื่นของคุณได้โดยไม่ต้องคัดลอกไปยัง Drive เอง" },
          { title: "รูปภาพ เสียง และวิดีโอในมุมมอง", text: "ดูรูปภาพจาก Drive และเล่นเสียงกับวิดีโอได้โดยไม่ต้องออกจากมุมมอง" },
          { title: "อัปเดตอัตโนมัติ", text: "เมื่อคุณหยุดใช้ Stella สักพัก ระบบจะติดตั้งอัปเดตให้เองแม้งานยังดำเนินอยู่" },
        ],
        more: ["ในส่วนไฟล์ คุณลบสำเนาที่ Stella สร้างไว้สำหรับลิงก์ได้โดยไม่ต้องลบต้นฉบับ", "หากคำตอบค้างหรือข้อความของคุณไม่ได้รับคำตอบ Stella จะแจ้งให้ทราบแทนที่จะรอต่อไป", "สัญลักษณ์การทำงานในแชตจะเคลื่อนไหวจนกว่า Stella จะทำงานเสร็จ", "แม้การเชื่อมต่อจะช้า แชตยาว ๆ ก็จะเปิดที่ข้อความล่าสุด", "เมื่อคุณพูดเพื่อพิมพ์ข้อความยาว ๆ ช่องข้อความจะเลื่อนตามคำพูดของคุณ เว้นแต่คุณจะเลื่อนกลับขึ้นไปเอง", "เมื่อเลือกตัวเลือกในคำตอบ ตัวเลือกนั้นจะยังมีเครื่องหมายกำกับบนอุปกรณ์ทุกเครื่องของคุณ", "หากงานบนคลาวด์บันทึกไฟล์ไม่ได้ Stella จะเก็บไฟล์ไว้แล้วลองอีกครั้ง"],
      },
      he: {
        title: "הקבצים שלך בכל מחשב",
        summary: "אפשר לפתוח במחשב אחר קובץ ש־Stella קישרה אליו, לנגן סרטונים ישירות בתצוגה ולתת ל־Stella להתעדכן בזמן שמשימות רצות.",
        highlights: [
          { title: "פתיחת קבצים במחשב אחר", text: "אם Stella מוסיפה קישור לקובץ בתשובה או בתצוגה, אפשר לפתוח אותו גם במחשבים האחרים שלך. אין צורך להעתיק אותו ל־Drive בעצמך." },
          { title: "תמונות, שמע ווידאו בתצוגות", text: "אפשר לראות תמונות מ־Drive ולנגן שמע ווידאו בלי לצאת מהתצוגה." },
          { title: "עדכונים אוטומטיים", text: "כשלוקחים הפסקה מהשימוש ב־Stella, העדכונים מותקנים אוטומטית גם אם משימות עדיין רצות." },
        ],
        more: ["ב״קבצים״ אפשר למחוק את העותקים ש־Stella יוצרת עבור קישורים בלי למחוק את הקבצים המקוריים.", "אם תשובה נתקעת או שההודעה שלך נשארת ללא מענה, Stella מודיעה על כך במקום להמשיך לחכות.", "סמל הפעילות בצ׳אט ממשיך לזוז עד ש־Stella מסיימת לעבוד.", "גם בחיבור איטי, שיחה ארוכה נפתחת בהודעה האחרונה.", "בהכתבת הודעה ארוכה, תיבת ההודעה נגללת בקצב הדיבור שלך, אלא אם גוללים חזרה למעלה.", "אפשרות שבחרת בתשובה נשארת מסומנת בכל המכשירים שלך.", "אם משימה בענן לא מצליחה לשמור את הקבצים שלה, Stella שומרת אותם אצלה ומנסה שוב."],
      },
    },
  },
  {
    date: "2026-12-16",
    release: 113,
    at: "2026-12-16T18:57:58.082Z",
    title: "Cloud GPUs, and a sharper Browser",
    summary: "Stella can now rent a powerful graphics card when a job needs one, schedules can use the model you choose, and pages in the Browser panel are sharper.",
    tags: ["New", "Improvements", "Fixes"],
    demos: [
      { id: "cloud-gpu", label: "Asked to make a Lisbon photo sharp enough for a poster, Stella's task rents a cloud GPU, upscales the photo, saves it to Drive and shuts the GPU down, then she replies that it's ready." },
      { id: "sharp-browser", label: "A Lisbon walking guide open in the Browser panel turns from soft to sharp as a line sweeps across the page." },
    ],
    highlights: [
      { title: "Cloud GPUs", text: "Ask for something that needs a powerful graphics card, and Stella rents one, brings the result back and shuts it down. It counts toward your Stella usage.", demo: "cloud-gpu" },
      { title: "Pick a model for a schedule", text: "Scheduled tasks can now run on the model you choose. Just say which one when you set it up." },
      { title: "Sharper Browser", text: "Pages in the Browser panel now show at your screen's full sharpness.", demo: "sharp-browser" },
    ],
    more: ["Cloud tasks are more reliable: long or busy ones keep going instead of stopping partway, and very large results come through.", "Cloud tasks no longer stop for budget when you still have enough credit.", "Cloud tasks can use Stella's cloud browser on the first try.", "Closing the tasks list puts the cursor back in the message box, so you can keep typing.", "On an unsteady connection, Stella's installer picks up an interrupted download where it left off.", "Stella closes faster when you quit.", "“Open with” lets you pick which app on your computer opens a file.", "In your Drive folders, you can rename files and drag them into other folders, and “Undo” puts a moved file back.", "“Copy image” now works for JPEG, WebP, GIF and other common formats, not just PNG.", "On Mac and Windows, Stella uses less memory while it's minimized."],
    translations: {
      es: {
        title: "GPU en la nube y un Navegador más nítido",
        summary: "Stella ya puede alquilar una tarjeta gráfica potente cuando un trabajo la necesita, las tareas programadas pueden usar el modelo que elijas y las páginas del panel Navegador se ven más nítidas.",
        highlights: [
          { title: "GPU en la nube", text: "Pide algo que necesite una tarjeta gráfica potente y Stella alquila una, te trae el resultado y la apaga. Cuenta como parte de tu uso de Stella.", demo: "cloud-gpu" },
          { title: "Elige un modelo para una tarea programada", text: "Las tareas programadas ya pueden funcionar con el modelo que elijas. Solo di cuál quieres al crearlas." },
          { title: "Un Navegador más nítido", text: "Las páginas del panel Navegador ahora se ven con toda la nitidez de tu pantalla.", demo: "sharp-browser" },
        ],
        more: ["Las tareas en la nube son más fiables: las largas o con mucho trabajo siguen adelante en lugar de pararse a medias, y los resultados muy grandes llegan bien.", "Las tareas en la nube ya no se detienen por presupuesto cuando aún te queda crédito suficiente.", "Las tareas en la nube pueden usar el navegador en la nube de Stella a la primera.", "Al cerrar la lista de tareas, el cursor vuelve al cuadro de mensaje para que sigas escribiendo.", "Con una conexión inestable, el instalador de Stella retoma la descarga interrumpida donde se quedó.", "Stella se cierra más rápido cuando sales.", "«Abrir con» te permite elegir qué aplicación de tu ordenador abre un archivo.", "En tus carpetas de Drive puedes cambiar el nombre de los archivos y arrastrarlos a otras carpetas, y «Deshacer» devuelve a su sitio un archivo movido.", "«Copiar imagen» ahora funciona con JPEG, WebP, GIF y otros formatos habituales, no solo con PNG.", "En Mac y Windows, Stella usa menos memoria mientras está minimizada."],
      },
      fr: {
        title: "Des GPU dans le cloud et un Navigateur plus net",
        summary: "Stella peut désormais louer une carte graphique puissante quand une tâche en a besoin, les tâches planifiées peuvent utiliser le modèle de votre choix et les pages du panneau Navigateur sont plus nettes.",
        highlights: [
          { title: "GPU dans le cloud", text: "Demandez quelque chose qui nécessite une carte graphique puissante : Stella en loue une, vous rapporte le résultat, puis l'éteint. C'est compté dans votre utilisation de Stella.", demo: "cloud-gpu" },
          { title: "Choisissez un modèle pour une tâche planifiée", text: "Les tâches planifiées peuvent désormais s'exécuter avec le modèle de votre choix. Dites simplement lequel au moment de les créer." },
          { title: "Un Navigateur plus net", text: "Les pages du panneau Navigateur s'affichent désormais avec toute la netteté de votre écran.", demo: "sharp-browser" },
        ],
        more: ["Les tâches dans le cloud sont plus fiables : celles qui sont longues ou chargées continuent au lieu de s'arrêter en cours de route, et les très gros résultats arrivent bien.", "Les tâches dans le cloud ne s'arrêtent plus pour une question de budget quand il vous reste assez de crédit.", "Les tâches dans le cloud peuvent utiliser le navigateur cloud de Stella du premier coup.", "Quand vous fermez la liste des tâches, le curseur revient dans la zone de message et vous pouvez continuer à écrire.", "Si la connexion est instable, le programme d'installation de Stella reprend le téléchargement interrompu là où il s'était arrêté.", "Stella se ferme plus vite quand vous quittez l'application.", "« Ouvrir avec » vous permet de choisir quelle application de votre ordinateur ouvre un fichier.", "Dans vos dossiers Drive, vous pouvez renommer des fichiers et les faire glisser vers d'autres dossiers, et « Annuler » remet à sa place un fichier déplacé.", "« Copier l’image » fonctionne désormais avec JPEG, WebP, GIF et d'autres formats courants, et plus seulement avec PNG.", "Sur Mac et Windows, Stella utilise moins de mémoire quand sa fenêtre est réduite."],
      },
      de: {
        title: "Cloud-GPUs und ein schärferer Browser",
        summary: "Stella kann jetzt eine leistungsstarke Grafikkarte mieten, wenn eine Aufgabe sie braucht, geplante Aufgaben können das Modell deiner Wahl nutzen, und Seiten im Browser-Panel sind schärfer.",
        highlights: [
          { title: "Cloud-GPUs", text: "Bitte um etwas, das eine leistungsstarke Grafikkarte braucht: Stella mietet eine, bringt dir das Ergebnis und schaltet sie wieder ab. Das zählt zu deiner Stella-Nutzung.", demo: "cloud-gpu" },
          { title: "Ein Modell für geplante Aufgaben wählen", text: "Geplante Aufgaben können jetzt mit dem Modell deiner Wahl laufen. Sag beim Einrichten einfach, welches es sein soll." },
          { title: "Schärferer Browser", text: "Seiten im Browser-Panel werden jetzt in der vollen Schärfe deines Bildschirms angezeigt.", demo: "sharp-browser" },
        ],
        more: ["Cloud-Aufgaben sind zuverlässiger: Lange oder umfangreiche laufen weiter, statt mittendrin zu stoppen, und sehr große Ergebnisse kommen an.", "Cloud-Aufgaben stoppen nicht mehr wegen des Budgets, wenn du noch genug Guthaben hast.", "Cloud-Aufgaben können Stellas Cloud-Browser gleich beim ersten Versuch nutzen.", "Wenn du die Aufgabenliste schließt, steht der Cursor wieder im Eingabefeld und du kannst weiterschreiben.", "Bei instabiler Verbindung setzt das Installationsprogramm von Stella einen unterbrochenen Download dort fort, wo er aufgehört hat.", "Stella schließt sich schneller, wenn du sie beendest.", "Mit „Öffnen mit“ wählst du, welche App auf deinem Computer eine Datei öffnet.", "In deinen Drive-Ordnern kannst du Dateien umbenennen und in andere Ordner ziehen, und „Rückgängig“ bringt eine verschobene Datei zurück.", "„Bild kopieren“ funktioniert jetzt mit JPEG, WebP, GIF und anderen gängigen Formaten, nicht nur mit PNG.", "Auf Mac und Windows braucht Stella weniger Speicher, solange das Fenster minimiert ist."],
      },
      it: {
        title: "GPU nel cloud e un Browser più nitido",
        summary: "Ora Stella può noleggiare una scheda grafica potente quando un lavoro lo richiede, le attività programmate possono usare il modello che scegli e le pagine nel pannello Browser sono più nitide.",
        highlights: [
          { title: "GPU nel cloud", text: "Chiedi qualcosa che richiede una scheda grafica potente: Stella ne noleggia una, ti porta il risultato e la spegne. Rientra nel tuo utilizzo di Stella.", demo: "cloud-gpu" },
          { title: "Scegli un modello per un'attività programmata", text: "Le attività programmate ora possono usare il modello che scegli. Basta dire quale quando le imposti." },
          { title: "Un Browser più nitido", text: "Le pagine nel pannello Browser ora si vedono con tutta la nitidezza del tuo schermo.", demo: "sharp-browser" },
        ],
        more: ["Le attività nel cloud sono più affidabili: quelle lunghe o impegnative vanno avanti invece di fermarsi a metà, e i risultati molto grandi arrivano a destinazione.", "Le attività nel cloud non si fermano più per il budget quando hai ancora credito sufficiente.", "Le attività nel cloud riescono a usare il browser cloud di Stella al primo tentativo.", "Quando chiudi l'elenco delle attività, il cursore torna nella casella del messaggio e puoi continuare a scrivere.", "Con una connessione instabile, il programma di installazione di Stella riprende il download interrotto da dove si era fermato.", "Stella si chiude più in fretta quando esci.", "“Apri con” ti permette di scegliere quale app del tuo computer apre un file.", "Nelle tue cartelle di Drive puoi rinominare i file e trascinarli in altre cartelle, e “Annulla” rimette a posto un file spostato.", "“Copia immagine” ora funziona con JPEG, WebP, GIF e altri formati comuni, non solo con PNG.", "Su Mac e Windows, Stella usa meno memoria quando è ridotta a icona."],
      },
      pt: {
        title: "GPUs na nuvem e um Navegador mais nítido",
        summary: "Agora a Stella pode alugar uma placa de vídeo potente quando um trabalho precisa, as tarefas agendadas podem usar o modelo que você escolher e as páginas no painel Navegador estão mais nítidas.",
        highlights: [
          { title: "GPUs na nuvem", text: "Peça algo que precise de uma placa de vídeo potente, e a Stella aluga uma, traz o resultado e a desliga. Isso conta no seu uso da Stella.", demo: "cloud-gpu" },
          { title: "Escolha um modelo para uma tarefa agendada", text: "As tarefas agendadas agora podem rodar no modelo que você escolher. É só dizer qual na hora de criar." },
          { title: "Navegador mais nítido", text: "As páginas no painel Navegador agora aparecem com toda a nitidez da sua tela.", demo: "sharp-browser" },
        ],
        more: ["As tarefas na nuvem estão mais confiáveis: as longas ou com muito trabalho seguem em frente em vez de parar no meio, e resultados muito grandes chegam direitinho.", "As tarefas na nuvem não param mais por causa do orçamento quando você ainda tem crédito suficiente.", "As tarefas na nuvem conseguem usar o navegador na nuvem da Stella de primeira.", "Ao fechar a lista de tarefas, o cursor volta para a caixa de mensagem e você pode continuar digitando.", "Com uma conexão instável, o instalador da Stella retoma o download interrompido de onde parou.", "A Stella fecha mais rápido quando você sai.", "“Abrir com” permite escolher qual aplicativo do seu computador abre um arquivo.", "Nas suas pastas do Drive, você pode renomear arquivos e arrastá-los para outras pastas, e “Desfazer” devolve um arquivo movido ao lugar de antes.", "“Copiar imagem” agora funciona com JPEG, WebP, GIF e outros formatos comuns, não só com PNG.", "No Mac e no Windows, a Stella usa menos memória enquanto está minimizada."],
      },
      nl: {
        title: "GPU's in de cloud en een scherpere browser",
        summary: "Stella kan nu een krachtige grafische kaart huren als een klus die nodig heeft, geplande taken kunnen het model gebruiken dat jij kiest en pagina's in het browserpaneel zijn scherper.",
        highlights: [
          { title: "GPU's in de cloud", text: "Vraag om iets waarvoor een krachtige grafische kaart nodig is, en Stella huurt er een, brengt je het resultaat en zet hem weer uit. Het telt mee voor je Stella-gebruik.", demo: "cloud-gpu" },
          { title: "Kies een model voor een geplande taak", text: "Geplande taken kunnen nu draaien op het model dat jij kiest. Zeg er gewoon bij welk model je wilt als je de taak instelt." },
          { title: "Scherpere browser", text: "Pagina's in het browserpaneel worden nu op de volledige scherpte van je scherm getoond.", demo: "sharp-browser" },
        ],
        more: ["Cloudtaken zijn betrouwbaarder: lange of drukke taken gaan door in plaats van halverwege te stoppen, en heel grote resultaten komen goed aan.", "Cloudtaken stoppen niet meer vanwege het budget als je nog genoeg tegoed hebt.", "Cloudtaken kunnen Stella's cloudbrowser meteen bij de eerste poging gebruiken.", "Als je de takenlijst sluit, staat de cursor weer in het berichtvak en kun je verder typen.", "Bij een haperende verbinding gaat het installatieprogramma van Stella met een onderbroken download verder waar die was gebleven.", "Stella sluit sneller als je haar afsluit.", "Met ‘Open met’ kies je welke app op je computer een bestand opent.", "In je Drive-mappen kun je bestanden een andere naam geven en naar andere mappen slepen, en ‘Ongedaan maken’ zet een verplaatst bestand terug.", "‘Afbeelding kopiëren’ werkt nu ook met JPEG, WebP, GIF en andere gangbare formaten, niet alleen met PNG.", "Op Mac en Windows gebruikt Stella minder geheugen zolang het venster geminimaliseerd is."],
      },
      ru: {
        title: "Облачные GPU и более чёткий браузер",
        summary: "Stella теперь может арендовать мощную видеокарту, когда она нужна для задачи, задачи по расписанию могут работать на выбранной вами модели, а страницы на панели «Браузер» стали чётче.",
        highlights: [
          { title: "Облачные GPU", text: "Попросите о чём-то, для чего нужна мощная видеокарта: Stella арендует её, принесёт результат и отключит её. Это учитывается в вашем использовании Stella.", demo: "cloud-gpu" },
          { title: "Выбор модели для задачи по расписанию", text: "Задачи по расписанию теперь могут работать на выбранной вами модели. Просто скажите, на какой, когда будете создавать задачу." },
          { title: "Более чёткий браузер", text: "Страницы на панели «Браузер» теперь отображаются со всей чёткостью вашего экрана.", demo: "sharp-browser" },
        ],
        more: ["Облачные задачи стали надёжнее: долгие и насыщенные продолжают работу, а не останавливаются на полпути, а очень большие результаты доходят.", "Облачные задачи больше не останавливаются из-за бюджета, если на балансе ещё достаточно средств.", "Облачные задачи могут пользоваться облачным браузером Stella с первой попытки.", "Когда вы закрываете список задач, курсор возвращается в поле сообщения, и можно печатать дальше.", "При нестабильном соединении установщик Stella продолжает прерванную загрузку с того места, где она остановилась.", "Stella быстрее закрывается при выходе.", "«Открыть с помощью» позволяет выбрать, какое приложение на вашем компьютере откроет файл.", "В папках Drive можно переименовывать файлы и перетаскивать их в другие папки, а «Отменить» возвращает перемещённый файл на место.", "«Копировать изображение» теперь работает с JPEG, WebP, GIF и другими распространёнными форматами, а не только с PNG.", "На Mac и Windows Stella занимает меньше памяти, пока её окно свёрнуто."],
      },
      ja: {
        title: "クラウド GPU と、よりくっきりしたブラウザ",
        summary: "作業に必要なとき、Stella が高性能なグラフィックカードをレンタルできるようになりました。スケジュールしたタスクで使うモデルを選べるようになり、ブラウザパネルのページもよりくっきり表示されます。",
        highlights: [
          { title: "クラウド GPU", text: "高性能なグラフィックカードが必要なことを頼むと、Stella が 1 台レンタルし、結果を届けてから停止します。Stella の利用量に含まれます。", demo: "cloud-gpu" },
          { title: "スケジュールのモデルを選べる", text: "スケジュールしたタスクを、選んだモデルで実行できるようになりました。設定するときに、使いたいモデルを伝えるだけです。" },
          { title: "よりくっきりしたブラウザ", text: "ブラウザパネルのページが、お使いの画面の鮮明さをフルに生かして表示されるようになりました。", demo: "sharp-browser" },
        ],
        more: ["クラウドのタスクがより安定しました。長いタスクや処理の多いタスクも途中で止まらずに続き、とても大きな結果もきちんと届きます。", "クレジットが十分に残っているのに、クラウドのタスクが予算を理由に止まることがなくなりました。", "クラウドのタスクが、Stella のクラウドブラウザを 1 回目から使えるようになりました。", "タスク一覧を閉じるとカーソルがメッセージ入力欄に戻り、そのまま入力を続けられます。", "接続が不安定なときも、Stella のインストーラーは中断したダウンロードを途中から再開します。", "終了するとき、Stella がこれまでより早く閉じるようになりました。", "「このアプリケーションで開く」で、パソコンのどのアプリでファイルを開くかを選べます。", "Drive のフォルダで、ファイルの名前を変えたり、別のフォルダへドラッグしたりできます。移動したファイルは「元に戻す」で元の場所に戻せます。", "「画像をコピー」が、PNG だけでなく JPEG、WebP、GIF などの一般的な形式でも使えるようになりました。", "Mac と Windows では、最小化している間の Stella のメモリ使用量が減りました。"],
      },
      "zh-Hans": {
        title: "云端 GPU，以及更清晰的浏览器",
        summary: "任务需要时，Stella 现在可以租用强大的显卡；定时任务可以使用你选择的模型；“浏览器”面板中的页面也更清晰了。",
        highlights: [
          { title: "云端 GPU", text: "提出需要强大显卡的请求，Stella 就会租用一块，把结果带回来，然后将它关闭。这会计入你的 Stella 用量。", demo: "cloud-gpu" },
          { title: "为定时任务选择模型", text: "定时任务现在可以用你选择的模型运行。设置时说一声要用哪个就行。" },
          { title: "更清晰的浏览器", text: "“浏览器”面板中的页面现在会以你屏幕的最高清晰度显示。", demo: "sharp-browser" },
        ],
        more: ["云端任务更可靠了：耗时长或工作量大的任务会继续运行，不再中途停下，非常大的结果也能顺利送达。", "只要你的额度还足够，云端任务就不会再因预算而停止。", "云端任务第一次尝试就能用上 Stella 的云端浏览器。", "关闭任务列表后，光标会回到消息输入框，你可以接着输入。", "网络不稳定时，Stella 的安装程序会从中断的地方继续下载。", "退出时，Stella 关闭得更快了。", "用“打开方式”可以选择由电脑上的哪个应用打开文件。", "在你的 Drive 文件夹里，可以重命名文件，也可以把文件拖到其他文件夹；点“撤销”可将移动过的文件放回原处。", "“复制图片”现在支持 JPEG、WebP、GIF 等常见格式，不再只限于 PNG。", "在 Mac 和 Windows 上，Stella 最小化时占用的内存更少。"],
      },
      "zh-Hant": {
        title: "雲端 GPU，以及更清晰的瀏覽器",
        summary: "工作需要時，Stella 現在可以租用強大的顯示卡；排程任務可以使用你選擇的模型；「瀏覽器」面板中的頁面也更清晰了。",
        highlights: [
          { title: "雲端 GPU", text: "提出需要強大顯示卡的要求，Stella 就會租用一張，把結果帶回來，然後將它關閉。這會計入你的 Stella 用量。", demo: "cloud-gpu" },
          { title: "為排程任務選擇模型", text: "排程任務現在可以用你選擇的模型執行。設定時說一聲要用哪個就行。" },
          { title: "更清晰的瀏覽器", text: "「瀏覽器」面板中的頁面現在會以你螢幕的最高清晰度顯示。", demo: "sharp-browser" },
        ],
        more: ["雲端任務更可靠了：耗時長或工作量大的任務會繼續執行，不再中途停下，非常大的結果也能順利送達。", "只要你的額度還足夠，雲端任務就不會再因預算而停止。", "雲端任務第一次嘗試就能用上 Stella 的雲端瀏覽器。", "關閉任務列表後，游標會回到訊息輸入框，你可以接著輸入。", "網路不穩定時，Stella 的安裝程式會從中斷的地方繼續下載。", "結束時，Stella 關閉得更快了。", "用「打開方式」可以選擇由電腦上的哪個應用程式開啟檔案。", "在你的 Drive 資料夾裡，可以重新命名檔案，也可以把檔案拖到其他資料夾；按「還原」可將移動過的檔案放回原處。", "「複製圖片」現在支援 JPEG、WebP、GIF 等常見格式，不再只限於 PNG。", "在 Mac 和 Windows 上，Stella 最小化時佔用的記憶體更少。"],
      },
      ko: {
        title: "클라우드 GPU, 그리고 더 선명해진 브라우저",
        summary: "이제 작업에 필요하면 Stella가 강력한 그래픽 카드를 빌릴 수 있고, 예약 작업에 원하는 모델을 쓸 수 있으며, 브라우저 패널의 페이지가 더 선명해졌습니다.",
        highlights: [
          { title: "클라우드 GPU", text: "강력한 그래픽 카드가 필요한 일을 부탁하면 Stella가 하나를 빌려 결과를 가져온 뒤 종료합니다. Stella 사용량에 포함됩니다.", demo: "cloud-gpu" },
          { title: "예약 작업의 모델 선택", text: "이제 예약 작업을 원하는 모델로 실행할 수 있습니다. 설정할 때 어떤 모델을 쓸지 말하기만 하면 됩니다." },
          { title: "더 선명해진 브라우저", text: "이제 브라우저 패널의 페이지가 화면이 낼 수 있는 최대 선명도로 표시됩니다.", demo: "sharp-browser" },
        ],
        more: ["클라우드 작업이 더 안정적입니다. 길거나 처리할 일이 많은 작업도 도중에 멈추지 않고 계속되며, 아주 큰 결과도 제대로 전달됩니다.", "크레딧이 충분히 남아 있으면 클라우드 작업이 더 이상 예산 때문에 멈추지 않습니다.", "클라우드 작업이 Stella의 클라우드 브라우저를 첫 시도에 바로 사용할 수 있습니다.", "작업 목록을 닫으면 커서가 메시지 입력창으로 돌아와 계속 입력할 수 있습니다.", "연결이 불안정해도 Stella 설치 프로그램이 중단된 다운로드를 멈춘 지점부터 이어서 받습니다.", "종료할 때 Stella가 더 빨리 닫힙니다.", "‘다음으로 열기’에서 컴퓨터의 어떤 앱으로 파일을 열지 고를 수 있습니다.", "Drive 폴더에서 파일 이름을 바꾸고 다른 폴더로 끌어다 놓을 수 있으며, ‘실행 취소’를 누르면 옮긴 파일이 제자리로 돌아갑니다.", "‘이미지 복사’가 이제 PNG뿐 아니라 JPEG, WebP, GIF 등 널리 쓰이는 형식에서도 작동합니다.", "Mac과 Windows에서는 창을 최소화해 둔 동안 Stella가 메모리를 덜 사용합니다."],
      },
      pl: {
        title: "GPU w chmurze i ostrzejsza Przeglądarka",
        summary: "Stella może teraz wynająć mocną kartę graficzną, gdy wymaga tego zadanie, zaplanowane zadania mogą korzystać z wybranego przez ciebie modelu, a strony w panelu Przeglądarka są ostrzejsze.",
        highlights: [
          { title: "GPU w chmurze", text: "Poproś o coś, co wymaga mocnej karty graficznej, a Stella ją wynajmie, dostarczy wynik i ją wyłączy. Wlicza się to do twojego wykorzystania Stelli.", demo: "cloud-gpu" },
          { title: "Wybierz model dla zaplanowanego zadania", text: "Zaplanowane zadania mogą teraz działać na wybranym przez ciebie modelu. Po prostu powiedz, na którym, gdy je ustawiasz." },
          { title: "Ostrzejsza Przeglądarka", text: "Strony w panelu Przeglądarka wyświetlają się teraz z pełną ostrością twojego ekranu.", demo: "sharp-browser" },
        ],
        more: ["Zadania w chmurze są bardziej niezawodne: długie lub intensywne działają dalej, zamiast zatrzymywać się w połowie, a bardzo duże wyniki docierają bez problemu.", "Zadania w chmurze nie zatrzymują się już z powodu budżetu, gdy masz jeszcze wystarczająco dużo środków.", "Zadania w chmurze mogą korzystać z przeglądarki Stelli w chmurze już za pierwszym razem.", "Po zamknięciu listy zadań kursor wraca do pola wiadomości i możesz pisać dalej.", "Przy niestabilnym połączeniu instalator Stelli wznawia przerwane pobieranie od miejsca, w którym się zatrzymało.", "Stella szybciej się zamyka, gdy kończysz pracę.", "„Otwórz za pomocą” pozwala wybrać, która aplikacja na komputerze otworzy plik.", "W folderach Drive możesz zmieniać nazwy plików i przeciągać je do innych folderów, a „Cofnij” przywraca przeniesiony plik na miejsce.", "„Kopiuj obraz” działa teraz z JPEG, WebP, GIF i innymi popularnymi formatami, nie tylko z PNG.", "Na Macu i w Windows Stella zużywa mniej pamięci, gdy jest zminimalizowana."],
      },
      sv: {
        title: "GPU:er i molnet och en skarpare webbläsare",
        summary: "Stella kan nu hyra ett kraftfullt grafikkort när ett jobb behöver det, schemalagda uppgifter kan använda modellen du väljer och sidor i webbläsarpanelen är skarpare.",
        highlights: [
          { title: "GPU:er i molnet", text: "Be om något som kräver ett kraftfullt grafikkort, så hyr Stella ett, kommer tillbaka med resultatet och stänger av det. Det räknas in i din Stella-användning.", demo: "cloud-gpu" },
          { title: "Välj modell för en schemalagd uppgift", text: "Schemalagda uppgifter kan nu köras på modellen du väljer. Säg bara vilken när du lägger upp uppgiften." },
          { title: "Skarpare webbläsare", text: "Sidor i webbläsarpanelen visas nu med skärmens fulla skärpa.", demo: "sharp-browser" },
        ],
        more: ["Molnuppgifter är mer tillförlitliga: långa eller intensiva uppgifter fortsätter i stället för att stanna halvvägs, och mycket stora resultat kommer fram.", "Molnuppgifter stannar inte längre på grund av budgeten när du har tillräckligt med saldo kvar.", "Molnuppgifter kan använda Stellas molnwebbläsare på första försöket.", "När du stänger uppgiftslistan hamnar markören i meddelandefältet igen, så att du kan fortsätta skriva.", "Vid en ostadig anslutning återupptar Stellas installationsprogram en avbruten nedladdning där den slutade.", "Stella stängs snabbare när du avslutar.", "Med ”Öppna med” väljer du vilken app på datorn som öppnar en fil.", "I dina Drive-mappar kan du byta namn på filer och dra dem till andra mappar, och ”Ångra” lägger tillbaka en flyttad fil.", "”Kopiera bild” fungerar nu med JPEG, WebP, GIF och andra vanliga format, inte bara PNG.", "På Mac och Windows använder Stella mindre minne medan fönstret är minimerat."],
      },
      nb: {
        title: "GPU-er i skyen og en skarpere nettleser",
        summary: "Stella kan nå leie et kraftig skjermkort når en jobb trenger det, planlagte oppgaver kan bruke modellen du velger, og sider i nettleserpanelet er skarpere.",
        highlights: [
          { title: "GPU-er i skyen", text: "Be om noe som krever et kraftig skjermkort, så leier Stella et, kommer tilbake med resultatet og slår det av. Det teller med i Stella-bruken din.", demo: "cloud-gpu" },
          { title: "Velg modell for en planlagt oppgave", text: "Planlagte oppgaver kan nå kjøre på modellen du velger. Bare si hvilken når du setter opp oppgaven." },
          { title: "Skarpere nettleser", text: "Sider i nettleserpanelet vises nå med skjermens fulle skarphet.", demo: "sharp-browser" },
        ],
        more: ["Skyoppgaver er mer pålitelige: Lange eller travle oppgaver fortsetter i stedet for å stoppe halvveis, og svært store resultater kommer fram.", "Skyoppgaver stopper ikke lenger på grunn av budsjettet når du fortsatt har nok kreditt.", "Skyoppgaver kan bruke Stellas skynettleser på første forsøk.", "Når du lukker oppgavelisten, er markøren tilbake i meldingsfeltet, så du kan skrive videre.", "Ved en ustabil tilkobling fortsetter Stellas installasjonsprogram en avbrutt nedlasting der den slapp.", "Stella lukkes raskere når du avslutter.", "Med «Åpne med» velger du hvilken app på datamaskinen som åpner en fil.", "I Drive-mappene dine kan du gi filer nytt navn og dra dem til andre mapper, og «Angre» legger en flyttet fil tilbake.", "«Kopier bilde» fungerer nå med JPEG, WebP, GIF og andre vanlige formater, ikke bare PNG.", "På Mac og Windows bruker Stella mindre minne mens vinduet er minimert."],
      },
      da: {
        title: "GPU'er i skyen og en skarpere browser",
        summary: "Stella kan nu leje et kraftigt grafikkort, når en opgave kræver det, planlagte opgaver kan bruge den model, du vælger, og sider i browserpanelet er skarpere.",
        highlights: [
          { title: "GPU'er i skyen", text: "Bed om noget, der kræver et kraftigt grafikkort, så lejer Stella et, kommer tilbage med resultatet og slukker det igen. Det tæller med i dit Stella-forbrug.", demo: "cloud-gpu" },
          { title: "Vælg en model til en planlagt opgave", text: "Planlagte opgaver kan nu køre på den model, du vælger. Sig bare hvilken, når du sætter opgaven op." },
          { title: "Skarpere browser", text: "Sider i browserpanelet vises nu med din skærms fulde skarphed.", demo: "sharp-browser" },
        ],
        more: ["Cloudopgaver er mere pålidelige: Lange eller travle opgaver fortsætter i stedet for at stoppe halvvejs, og meget store resultater når frem.", "Cloudopgaver stopper ikke længere på grund af budgettet, når du stadig har nok kredit.", "Cloudopgaver kan bruge Stellas cloudbrowser i første forsøg.", "Når du lukker opgavelisten, er markøren tilbage i beskedfeltet, så du kan skrive videre.", "Ved en ustabil forbindelse genoptager Stellas installationsprogram en afbrudt download, hvor den slap.", "Stella lukker hurtigere, når du afslutter.", "Med „Åbn med“ vælger du, hvilken app på din computer der åbner en fil.", "I dine Drive-mapper kan du omdøbe filer og trække dem over i andre mapper, og „Fortryd“ lægger en flyttet fil tilbage.", "„Kopiér billede“ virker nu med JPEG, WebP, GIF og andre almindelige formater, ikke kun PNG.", "På Mac og Windows bruger Stella mindre hukommelse, mens vinduet er minimeret."],
      },
      fi: {
        title: "Pilven grafiikkasuorittimet ja terävämpi selain",
        summary: "Stella voi nyt vuokrata tehokkaan näytönohjaimen, kun työ sitä vaatii, ajastetut tehtävät voivat käyttää valitsemaasi mallia, ja Selain-paneelin sivut ovat terävämpiä.",
        highlights: [
          { title: "Pilven grafiikkasuorittimet", text: "Pyydä jotain, mihin tarvitaan tehokas näytönohjain, niin Stella vuokraa sellaisen, tuo tuloksen ja sammuttaa sen. Se lasketaan mukaan Stella-käyttöösi.", demo: "cloud-gpu" },
          { title: "Valitse malli ajastetulle tehtävälle", text: "Ajastetut tehtävät voivat nyt toimia valitsemallasi mallilla. Kerro vain, millä, kun luot tehtävän." },
          { title: "Terävämpi selain", text: "Selain-paneelin sivut näkyvät nyt näyttösi täydellä terävyydellä.", demo: "sharp-browser" },
        ],
        more: ["Pilvitehtävät ovat luotettavampia: pitkät tai työläät tehtävät jatkuvat eivätkä pysähdy kesken, ja hyvin suuret tulokset tulevat perille.", "Pilvitehtävät eivät enää pysähdy budjetin takia, kun saldoa on vielä riittävästi.", "Pilvitehtävät voivat käyttää Stellan pilviselainta heti ensimmäisellä yrittämällä.", "Kun suljet tehtäväluettelon, kohdistin palaa viestikenttään ja voit jatkaa kirjoittamista.", "Kun yhteys pätkii, Stellan asennusohjelma jatkaa keskeytynyttä latausta siitä, mihin se jäi.", "Stella sulkeutuu nopeammin, kun lopetat sen.", "”Avaa ohjelmalla” antaa sinun valita, mikä tietokoneesi sovellus avaa tiedoston.", "Drive-kansioissasi voit nimetä tiedostoja uudelleen ja vetää niitä toisiin kansioihin, ja ”Kumoa” palauttaa siirretyn tiedoston paikalleen.", "”Kopioi kuva” toimii nyt myös JPEG-, WebP-, GIF- ja muilla yleisillä muodoilla, ei vain PNG:llä.", "Macissa ja Windowsissa Stella käyttää vähemmän muistia, kun sen ikkuna on pienennettynä."],
      },
      cs: {
        title: "GPU v cloudu a ostřejší Prohlížeč",
        summary: "Stella si teď může pronajmout výkonnou grafickou kartu, když ji úkol potřebuje, naplánované úkoly můžou používat model, který si vyberete, a stránky v panelu Prohlížeč jsou ostřejší.",
        highlights: [
          { title: "GPU v cloudu", text: "Požádejte o něco, co potřebuje výkonnou grafickou kartu, a Stella si ji pronajme, přinese výsledek a vypne ji. Započítává se to do vašeho využití Stelly.", demo: "cloud-gpu" },
          { title: "Vyberte model pro naplánovaný úkol", text: "Naplánované úkoly teď můžou běžet na modelu, který si vyberete. Stačí při nastavování říct, na kterém." },
          { title: "Ostřejší Prohlížeč", text: "Stránky v panelu Prohlížeč se teď zobrazují v plné ostrosti vaší obrazovky.", demo: "sharp-browser" },
        ],
        more: ["Cloudové úkoly jsou spolehlivější: dlouhé nebo náročné pokračují dál, místo aby se zastavily uprostřed, a velmi velké výsledky dorazí v pořádku.", "Cloudové úkoly se už nezastavují kvůli rozpočtu, když máte ještě dost kreditu.", "Cloudové úkoly můžou používat cloudový prohlížeč Stelly hned na první pokus.", "Když zavřete seznam úkolů, kurzor se vrátí do pole zprávy a můžete psát dál.", "Při nestabilním připojení naváže instalátor Stelly na přerušené stahování tam, kde skončilo.", "Stella se při ukončení zavírá rychleji.", "Přes „Otevřít v aplikaci“ si vyberete, která aplikace ve vašem počítači soubor otevře.", "Ve složkách na Drive můžete soubory přejmenovávat a přetahovat do jiných složek a „Vrátit zpět“ dá přesunutý soubor zase na místo.", "„Kopírovat obrázek“ teď funguje i pro JPEG, WebP, GIF a další běžné formáty, nejen pro PNG.", "Na Macu a ve Windows Stella zabírá méně paměti, když je minimalizovaná."],
      },
      el: {
        title: "GPU στο cloud και πιο ευκρινές πρόγραμμα περιήγησης",
        summary: "Η Stella μπορεί πλέον να νοικιάζει μια ισχυρή κάρτα γραφικών όταν τη χρειάζεται μια δουλειά, οι προγραμματισμένες εργασίες μπορούν να χρησιμοποιούν το μοντέλο που επιλέγετε, και οι σελίδες στο πλαίσιο «Πρόγραμμα περιήγησης» είναι πιο ευκρινείς.",
        highlights: [
          { title: "GPU στο cloud", text: "Ζητήστε κάτι που χρειάζεται ισχυρή κάρτα γραφικών και η Stella νοικιάζει μία, σας φέρνει το αποτέλεσμα και την απενεργοποιεί. Υπολογίζεται στη χρήση σας στη Stella.", demo: "cloud-gpu" },
          { title: "Επιλέξτε μοντέλο για μια προγραμματισμένη εργασία", text: "Οι προγραμματισμένες εργασίες μπορούν πλέον να εκτελούνται με το μοντέλο που επιλέγετε. Απλώς πείτε ποιο θέλετε όταν τις ρυθμίζετε." },
          { title: "Πιο ευκρινές πρόγραμμα περιήγησης", text: "Οι σελίδες στο πλαίσιο «Πρόγραμμα περιήγησης» εμφανίζονται πλέον με όλη την ευκρίνεια της οθόνης σας.", demo: "sharp-browser" },
        ],
        more: ["Οι εργασίες στο cloud είναι πιο αξιόπιστες: όσες είναι μεγάλες ή απαιτητικές συνεχίζουν αντί να σταματούν στη μέση, και τα πολύ μεγάλα αποτελέσματα φτάνουν κανονικά.", "Οι εργασίες στο cloud δεν σταματούν πλέον λόγω προϋπολογισμού όταν έχετε ακόμα αρκετή πίστωση.", "Οι εργασίες στο cloud μπορούν να χρησιμοποιούν το πρόγραμμα περιήγησης της Stella στο cloud με την πρώτη προσπάθεια.", "Όταν κλείνετε τη λίστα εργασιών, ο δρομέας επιστρέφει στο πλαίσιο μηνύματος για να συνεχίσετε να γράφετε.", "Με ασταθή σύνδεση, το πρόγραμμα εγκατάστασης της Stella συνεχίζει μια λήψη που διακόπηκε από το σημείο όπου σταμάτησε.", "Η Stella κλείνει πιο γρήγορα όταν κάνετε έξοδο.", "Με το «Άνοιγμα με» επιλέγετε ποια εφαρμογή του υπολογιστή σας ανοίγει ένα αρχείο.", "Στους φακέλους σας στο Drive μπορείτε να μετονομάζετε αρχεία και να τα σύρετε σε άλλους φακέλους, και η «Αναίρεση» επαναφέρει ένα αρχείο που μετακινήθηκε.", "Η «Αντιγραφή εικόνας» λειτουργεί πλέον με JPEG, WebP, GIF και άλλες συνηθισμένες μορφές, όχι μόνο με PNG.", "Σε Mac και Windows, η Stella χρησιμοποιεί λιγότερη μνήμη όσο είναι ελαχιστοποιημένη."],
      },
      tr: {
        title: "Bulut GPU'ları ve daha net bir Tarayıcı",
        summary: "Stella artık bir iş gerektirdiğinde güçlü bir ekran kartı kiralayabiliyor, zamanlanmış görevler seçtiğiniz modeli kullanabiliyor ve Tarayıcı panelindeki sayfalar daha net görünüyor.",
        highlights: [
          { title: "Bulut GPU'ları", text: "Güçlü bir ekran kartı gerektiren bir şey isteyin; Stella bir tane kiralar, sonucu getirir ve kartı kapatır. Bu, Stella kullanımınıza dahil edilir.", demo: "cloud-gpu" },
          { title: "Zamanlanmış görev için model seçin", text: "Zamanlanmış görevler artık seçtiğiniz modelle çalışabiliyor. Görevi ayarlarken hangisini istediğinizi söylemeniz yeterli." },
          { title: "Daha net Tarayıcı", text: "Tarayıcı panelindeki sayfalar artık ekranınızın tam netliğinde görünüyor.", demo: "sharp-browser" },
        ],
        more: ["Bulut görevleri daha güvenilir: uzun veya yoğun görevler yarıda durmak yerine devam ediyor ve çok büyük sonuçlar sorunsuz ulaşıyor.", "Hâlâ yeterli krediniz varken bulut görevleri artık bütçe yüzünden durmuyor.", "Bulut görevleri, Stella'nın bulut tarayıcısını ilk denemede kullanabiliyor.", "Görev listesini kapattığınızda imleç mesaj kutusuna geri dönüyor, böylece yazmaya devam edebiliyorsunuz.", "Bağlantı kararsız olduğunda Stella'nın yükleyicisi, yarıda kesilen indirmeye kaldığı yerden devam ediyor.", "Çıktığınızda Stella daha hızlı kapanıyor.", "“Birlikte aç” ile bir dosyayı bilgisayarınızdaki hangi uygulamanın açacağını seçebiliyorsunuz.", "Drive klasörlerinizde dosyaları yeniden adlandırabilir ve başka klasörlere sürükleyebilirsiniz; “Geri al” taşınan dosyayı eski yerine koyar.", "“Görseli kopyala” artık yalnızca PNG ile değil, JPEG, WebP, GIF ve diğer yaygın biçimlerle de çalışıyor.", "Mac ve Windows'ta Stella, simge durumuna küçültülmüşken daha az bellek kullanıyor."],
      },
      ro: {
        title: "GPU-uri în cloud și un Browser mai clar",
        summary: "Stella poate închiria acum o placă grafică puternică atunci când o lucrare are nevoie de ea, sarcinile programate pot folosi modelul ales de tine, iar paginile din panoul Browser sunt mai clare.",
        highlights: [
          { title: "GPU-uri în cloud", text: "Cere ceva ce are nevoie de o placă grafică puternică, iar Stella închiriază una, îți aduce rezultatul și o oprește. Se adaugă la utilizarea ta Stella.", demo: "cloud-gpu" },
          { title: "Alege un model pentru o sarcină programată", text: "Sarcinile programate pot rula acum pe modelul ales de tine. Spune doar pe care îl vrei când le configurezi." },
          { title: "Browser mai clar", text: "Paginile din panoul Browser se văd acum la claritatea maximă a ecranului tău.", demo: "sharp-browser" },
        ],
        more: ["Sarcinile din cloud sunt mai fiabile: cele lungi sau solicitante merg mai departe în loc să se oprească la jumătate, iar rezultatele foarte mari ajung cu bine.", "Sarcinile din cloud nu se mai opresc din cauza bugetului când mai ai destul credit.", "Sarcinile din cloud pot folosi browserul din cloud al Stellei din prima încercare.", "Când închizi lista de sarcini, cursorul revine în caseta de mesaj, ca să poți scrie în continuare.", "La o conexiune instabilă, programul de instalare Stella reia descărcarea întreruptă de unde a rămas.", "Stella se închide mai repede când ieși.", "Cu „Deschide cu” alegi ce aplicație de pe calculatorul tău deschide un fișier.", "În folderele tale din Drive poți redenumi fișiere și le poți trage în alte foldere, iar „Anulează” pune la loc un fișier mutat.", "„Copiază imaginea” funcționează acum cu JPEG, WebP, GIF și alte formate obișnuite, nu doar cu PNG.", "Pe Mac și Windows, Stella folosește mai puțină memorie cât timp este minimizată."],
      },
      hu: {
        title: "Felhőalapú GPU-k és élesebb Böngésző",
        summary: "Stella mostantól erős videokártyát bérelhet, ha egy munkához szükség van rá, az ütemezett feladatok az általad választott modellt használhatják, és a Böngésző panel oldalai élesebbek.",
        highlights: [
          { title: "Felhőalapú GPU-k", text: "Kérj valamit, amihez erős videokártya kell, és Stella bérel egyet, elhozza az eredményt, majd leállítja. Ez beleszámít a Stella-használatodba.", demo: "cloud-gpu" },
          { title: "Válassz modellt egy ütemezett feladathoz", text: "Az ütemezett feladatok mostantól az általad választott modellel futhatnak. Csak mondd meg, melyikkel, amikor beállítod a feladatot." },
          { title: "Élesebb Böngésző", text: "A Böngésző panel oldalai mostantól a képernyőd teljes élességével jelennek meg.", demo: "sharp-browser" },
        ],
        more: ["A felhőbeli feladatok megbízhatóbbak: a hosszú vagy sok munkával járó feladatok folytatódnak, és nem állnak le félúton, a nagyon nagy eredmények pedig rendben megérkeznek.", "A felhőbeli feladatok már nem állnak le a keret miatt, ha még van elég kredited.", "A felhőbeli feladatok már első próbálkozásra használni tudják Stella felhőböngészőjét.", "Ha bezárod a feladatlistát, a kurzor visszakerül az üzenetmezőbe, így folytathatod a gépelést.", "Ingadozó kapcsolatnál Stella telepítője onnan folytatja a megszakadt letöltést, ahol abbamaradt.", "Stella gyorsabban bezárul, amikor kilépsz.", "A „Társítás” menüben kiválaszthatod, hogy a számítógéped melyik alkalmazása nyisson meg egy fájlt.", "A Drive-mappáidban átnevezheted a fájlokat, és áthúzhatod őket más mappákba, a „Visszavonás” pedig visszateszi az áthelyezett fájlt.", "A „Kép másolása” mostantól JPEG, WebP, GIF és más gyakori formátumokkal is működik, nem csak PNG-vel.", "Macen és Windowson Stella kevesebb memóriát használ, amíg az ablaka kis méretben van."],
      },
      ar: {
        title: "وحدات معالجة رسومات سحابية ومتصفح أوضح",
        summary: "يمكن لـ Stella الآن استئجار بطاقة رسومات قوية عندما تحتاج إليها مهمة ما، ويمكن للمهام المجدولة استخدام النموذج الذي تختاره، وأصبحت الصفحات في لوحة المتصفح أكثر وضوحًا.",
        highlights: [
          { title: "وحدات معالجة الرسومات السحابية", text: "اطلب شيئًا يحتاج إلى بطاقة رسومات قوية، فتستأجر Stella واحدة وتعود إليك بالنتيجة ثم توقف تشغيلها. ويُحتسب ذلك ضمن استخدامك لـ Stella.", demo: "cloud-gpu" },
          { title: "اختر نموذجًا لمهمة مجدولة", text: "يمكن الآن تشغيل المهام المجدولة على النموذج الذي تختاره. ما عليك سوى ذكر النموذج عند إعداد المهمة." },
          { title: "متصفح أوضح", text: "تظهر الصفحات في لوحة المتصفح الآن بكامل وضوح شاشتك.", demo: "sharp-browser" },
        ],
        more: ["أصبحت المهام السحابية أكثر موثوقية: تواصل المهام الطويلة أو الكثيفة عملها بدلًا من أن تتوقف في منتصف الطريق، وتصل النتائج الكبيرة جدًا كما ينبغي.", "لم تعد المهام السحابية تتوقف بسبب الميزانية ما دام لديك رصيد كافٍ.", "يمكن للمهام السحابية استخدام متصفح Stella السحابي من المحاولة الأولى.", "عند إغلاق قائمة المهام يعود المؤشر إلى مربع الرسالة لتواصل الكتابة.", "عندما يكون الاتصال غير مستقر، يستأنف برنامج تثبيت Stella التنزيل الذي انقطع من حيث توقف.", "تُغلق Stella أسرع عند إنهائها.", "يتيح لك «فتح باستخدام» اختيار التطبيق الذي يفتح الملف على جهازك.", "في مجلداتك على Drive، يمكنك إعادة تسمية الملفات وسحبها إلى مجلدات أخرى، ويعيد «تراجع» الملف المنقول إلى مكانه.", "يعمل «نسخ الصورة» الآن مع JPEG وWebP وGIF وغيرها من الصيغ الشائعة، وليس مع PNG فقط.", "على Mac وWindows، تستهلك Stella ذاكرة أقل أثناء تصغير نافذتها."],
      },
      hi: {
        title: "क्लाउड GPU और ज़्यादा साफ़ ब्राउज़र",
        summary: "अब ज़रूरत पड़ने पर Stella किसी काम के लिए दमदार ग्राफ़िक्स कार्ड किराए पर ले सकती है, शेड्यूल किए गए कार्य आपका चुना हुआ मॉडल इस्तेमाल कर सकते हैं, और ब्राउज़र पैनल में पेज ज़्यादा साफ़ दिखते हैं।",
        highlights: [
          { title: "क्लाउड GPU", text: "कुछ ऐसा माँगें जिसके लिए दमदार ग्राफ़िक्स कार्ड चाहिए, और Stella एक किराए पर लेती है, नतीजा आप तक लाती है और उसे बंद कर देती है। यह आपके Stella उपयोग में गिना जाता है।", demo: "cloud-gpu" },
          { title: "शेड्यूल किए गए कार्य के लिए मॉडल चुनें", text: "शेड्यूल किए गए कार्य अब आपके चुने हुए मॉडल पर चल सकते हैं। कार्य सेट करते समय बस बता दें कि कौन-सा मॉडल चाहिए।" },
          { title: "ज़्यादा साफ़ ब्राउज़र", text: "ब्राउज़र पैनल में पेज अब आपकी स्क्रीन की पूरी स्पष्टता के साथ दिखते हैं।", demo: "sharp-browser" },
        ],
        more: ["क्लाउड कार्य अब ज़्यादा भरोसेमंद हैं: लंबे या भारी कार्य बीच में रुकने के बजाय चलते रहते हैं, और बहुत बड़े नतीजे भी ठीक से पहुँचते हैं।", "पर्याप्त क्रेडिट बचा हो, तो क्लाउड कार्य अब बजट की वजह से नहीं रुकते।", "क्लाउड कार्य Stella के क्लाउड ब्राउज़र को पहली ही कोशिश में इस्तेमाल कर सकते हैं।", "कार्य सूची बंद करने पर कर्सर वापस मैसेज बॉक्स में आ जाता है, ताकि आप लिखना जारी रख सकें।", "कनेक्शन अस्थिर हो, तो Stella का इंस्टॉलर रुके हुए डाउनलोड को वहीं से आगे बढ़ाता है जहाँ वह रुका था।", "बंद करने पर Stella अब ज़्यादा जल्दी बंद होती है।", "“इससे खोलें” से आप चुन सकते हैं कि आपके कंप्यूटर का कौन-सा ऐप फ़ाइल खोले।", "अपने Drive फ़ोल्डरों में आप फ़ाइलों का नाम बदल सकते हैं और उन्हें दूसरे फ़ोल्डरों में खींच सकते हैं, और “पूर्ववत करें” दूसरी जगह ले जाई गई फ़ाइल को वापस उसकी जगह रख देता है।", "“छवि कॉपी करें” अब सिर्फ़ PNG ही नहीं, JPEG, WebP, GIF और दूसरे आम फ़ॉर्मैट के साथ भी काम करता है।", "Mac और Windows पर, मिनिमाइज़ रहने के दौरान Stella कम मेमोरी इस्तेमाल करती है।"],
      },
      id: {
        title: "GPU di cloud, dan Browser yang lebih tajam",
        summary: "Stella kini bisa menyewa kartu grafis bertenaga saat suatu pekerjaan membutuhkannya, tugas terjadwal bisa memakai model pilihan Anda, dan halaman di panel Browser tampil lebih tajam.",
        highlights: [
          { title: "GPU di cloud", text: "Minta sesuatu yang membutuhkan kartu grafis bertenaga, lalu Stella menyewanya, membawakan hasilnya, dan mematikannya. Ini dihitung dalam penggunaan Stella Anda.", demo: "cloud-gpu" },
          { title: "Pilih model untuk tugas terjadwal", text: "Tugas terjadwal kini bisa berjalan dengan model pilihan Anda. Cukup sebutkan modelnya saat Anda mengaturnya." },
          { title: "Browser lebih tajam", text: "Halaman di panel Browser kini tampil dengan ketajaman penuh layar Anda.", demo: "sharp-browser" },
        ],
        more: ["Tugas cloud lebih andal: tugas yang panjang atau sibuk terus berjalan alih-alih berhenti di tengah jalan, dan hasil yang sangat besar tetap sampai.", "Tugas cloud tidak lagi berhenti karena anggaran saat kredit Anda masih cukup.", "Tugas cloud bisa memakai browser cloud Stella pada percobaan pertama.", "Saat daftar tugas ditutup, kursor kembali ke kotak pesan sehingga Anda bisa terus mengetik.", "Saat koneksi tidak stabil, penginstal Stella melanjutkan unduhan yang terputus dari titik terakhirnya.", "Stella menutup lebih cepat saat Anda keluar.", "“Buka dengan” memungkinkan Anda memilih aplikasi mana di komputer yang membuka sebuah file.", "Di folder Drive Anda, file bisa diganti namanya dan diseret ke folder lain, dan “Urungkan” mengembalikan file yang dipindahkan ke tempatnya.", "“Salin gambar” kini berfungsi untuk JPEG, WebP, GIF, dan format umum lainnya, bukan hanya PNG.", "Di Mac dan Windows, Stella memakai lebih sedikit memori saat diminimalkan."],
      },
      vi: {
        title: "GPU trên đám mây và Trình duyệt sắc nét hơn",
        summary: "Stella giờ có thể thuê card đồ họa mạnh khi công việc cần đến, tác vụ theo lịch có thể dùng mô hình bạn chọn, và các trang trong bảng Trình duyệt sắc nét hơn.",
        highlights: [
          { title: "GPU trên đám mây", text: "Hãy yêu cầu một việc cần card đồ họa mạnh, Stella sẽ thuê một chiếc, mang kết quả về rồi tắt nó đi. Phần này được tính vào mức sử dụng Stella của bạn.", demo: "cloud-gpu" },
          { title: "Chọn mô hình cho tác vụ theo lịch", text: "Tác vụ theo lịch giờ có thể chạy trên mô hình bạn chọn. Chỉ cần nói rõ mô hình nào khi bạn thiết lập." },
          { title: "Trình duyệt sắc nét hơn", text: "Các trang trong bảng Trình duyệt giờ hiển thị với độ sắc nét tối đa của màn hình bạn.", demo: "sharp-browser" },
        ],
        more: ["Tác vụ trên đám mây đáng tin cậy hơn: tác vụ dài hoặc nhiều việc vẫn tiếp tục thay vì dừng giữa chừng, và các kết quả rất lớn vẫn đến nơi.", "Tác vụ trên đám mây không còn dừng vì ngân sách khi bạn vẫn còn đủ tín dụng.", "Tác vụ trên đám mây có thể dùng trình duyệt đám mây của Stella ngay từ lần thử đầu tiên.", "Khi bạn đóng danh sách tác vụ, con trỏ trở lại ô nhập tin nhắn để bạn gõ tiếp.", "Khi kết nối không ổn định, trình cài đặt Stella tiếp tục lượt tải bị gián đoạn từ chỗ đã dừng.", "Stella đóng nhanh hơn khi bạn thoát.", "“Mở bằng” cho bạn chọn ứng dụng nào trên máy tính sẽ mở tệp.", "Trong các thư mục Drive, bạn có thể đổi tên tệp và kéo tệp sang thư mục khác, còn “Hoàn tác” đưa tệp đã chuyển về chỗ cũ.", "“Sao chép hình ảnh” giờ dùng được với JPEG, WebP, GIF và các định dạng phổ biến khác, không chỉ PNG.", "Trên Mac và Windows, Stella dùng ít bộ nhớ hơn khi đang thu nhỏ."],
      },
      th: {
        title: "GPU บนคลาวด์ และเบราว์เซอร์ที่คมชัดขึ้น",
        summary: "ตอนนี้ Stella เช่าการ์ดจอแรงๆ ได้เมื่องานต้องใช้ งานตามกำหนดเวลาใช้โมเดลที่คุณเลือกได้ และหน้าเว็บในแผงเบราว์เซอร์คมชัดขึ้น",
        highlights: [
          { title: "GPU บนคลาวด์", text: "ขอสิ่งที่ต้องใช้การ์ดจอแรงๆ แล้ว Stella จะเช่ามาให้ นำผลลัพธ์กลับมา แล้วปิดเครื่องที่เช่า โดยนับรวมในการใช้งาน Stella ของคุณ", demo: "cloud-gpu" },
          { title: "เลือกโมเดลให้งานตามกำหนดเวลา", text: "ตอนนี้งานตามกำหนดเวลาทำงานบนโมเดลที่คุณเลือกได้แล้ว แค่บอกว่าจะใช้โมเดลไหนตอนตั้งค่างาน" },
          { title: "เบราว์เซอร์คมชัดขึ้น", text: "ตอนนี้หน้าเว็บในแผงเบราว์เซอร์แสดงด้วยความคมชัดเต็มที่ของหน้าจอคุณ", demo: "sharp-browser" },
        ],
        more: ["งานบนคลาวด์เชื่อถือได้มากขึ้น งานที่ยาวหรือมีอะไรต้องทำเยอะจะทำต่อไปแทนที่จะหยุดกลางคัน และผลลัพธ์ขนาดใหญ่มากก็ส่งมาถึง", "งานบนคลาวด์จะไม่หยุดเพราะงบประมาณอีกต่อไปเมื่อคุณยังมีเครดิตเพียงพอ", "งานบนคลาวด์ใช้เบราว์เซอร์บนคลาวด์ของ Stella ได้ตั้งแต่ครั้งแรกที่ลอง", "เมื่อปิดรายการงาน เคอร์เซอร์จะกลับไปอยู่ในช่องข้อความ คุณจึงพิมพ์ต่อได้เลย", "เมื่อการเชื่อมต่อไม่เสถียร ตัวติดตั้ง Stella จะดาวน์โหลดส่วนที่ค้างไว้ต่อจากจุดที่หยุด", "Stella ปิดตัวเร็วขึ้นเมื่อคุณออกจากโปรแกรม", "“เปิดด้วย” ให้คุณเลือกได้ว่าจะใช้แอปไหนในคอมพิวเตอร์เปิดไฟล์", "ในโฟลเดอร์ Drive ของคุณ คุณเปลี่ยนชื่อไฟล์และลากไฟล์ไปยังโฟลเดอร์อื่นได้ และ “เลิกทำ” จะนำไฟล์ที่ย้ายกลับที่เดิม", "“คัดลอกรูปภาพ” ใช้ได้กับ JPEG, WebP, GIF และรูปแบบทั่วไปอื่นๆ แล้ว ไม่ใช่แค่ PNG", "บน Mac และ Windows นั้น Stella ใช้หน่วยความจำน้อยลงขณะย่อหน้าต่างอยู่"],
      },
      he: {
        title: "מעבדים גרפיים בענן ודפדפן חד יותר",
        summary: "Stella יכולה עכשיו לשכור כרטיס מסך חזק כשעבודה צריכה אותו, משימות מתוזמנות יכולות להשתמש במודל שבחרת, והדפים בחלונית הדפדפן חדים יותר.",
        highlights: [
          { title: "מעבדים גרפיים בענן", text: "אפשר לבקש משהו שדורש כרטיס מסך חזק, ו-Stella שוכרת אחד, מביאה את התוצאה ומכבה אותו. זה נכלל בשימוש שלך ב-Stella.", demo: "cloud-gpu" },
          { title: "בחירת מודל למשימה מתוזמנת", text: "משימות מתוזמנות יכולות עכשיו לרוץ על המודל שבחרת. פשוט אומרים איזה מודל כשמגדירים את המשימה." },
          { title: "דפדפן חד יותר", text: "הדפים בחלונית הדפדפן מוצגים עכשיו בחדות המלאה של המסך שלך.", demo: "sharp-browser" },
        ],
        more: ["משימות בענן אמינות יותר: משימות ארוכות או עמוסות ממשיכות במקום לעצור באמצע, ותוצאות גדולות מאוד מגיעות כמו שצריך.", "משימות בענן כבר לא נעצרות בגלל התקציב כשעדיין יש לך מספיק קרדיט.", "משימות בענן יכולות להשתמש בדפדפן הענן של Stella כבר בניסיון הראשון.", "כשסוגרים את רשימת המשימות, הסמן חוזר לתיבת ההודעה ואפשר להמשיך להקליד.", "כשהחיבור לא יציב, תוכנית ההתקנה של Stella ממשיכה הורדה שנקטעה מהמקום שבו נעצרה.", "Stella נסגרת מהר יותר כשיוצאים ממנה.", "„פתיחה באמצעות” מאפשרת לבחור איזו אפליקציה במחשב תפתח קובץ.", "בתיקיות ה-Drive שלך אפשר לשנות שמות של קבצים ולגרור אותם לתיקיות אחרות, ו„ביטול” מחזיר קובץ שהועבר למקומו.", "„העתק תמונה” עובד עכשיו עם JPEG, WebP, GIF ופורמטים נפוצים אחרים, לא רק עם PNG.", "ב-Mac וב-Windows, Stella משתמשת בפחות זיכרון כשהחלון שלה ממוזער."],
      },
    },
  },
  {
    date: "2026-12-15",
    release: 112,
    at: "2026-12-16T02:02:52.879Z",
    title: "Long messages always arrive",
    summary: "Long typed or dictated messages now reach Stella in full, and a message that can't be sent is clearly marked.",
    tags: ["Fixes"],
    highlights: [
      { title: "Long messages get through", text: "Very long typed or dictated messages now always reach Stella in full. Before, one could look sent without arriving." },
      { title: "Not sent, with Retry", text: "If a message can't be sent, it's marked “Not sent” and you can try again." },
    ],
    more: ["The Stella icon for running tasks moves the whole time tasks are in progress, whether or not the list is open.", "While the tasks list is open, its spinners and activity traces keep moving for as long as tasks are running.", "The working indicator stays on while a queued message waits its turn."],
    translations: {
      es: {
        title: "Los mensajes largos siempre llegan",
        summary: "Los mensajes largos, escritos o dictados, ahora llegan completos a Stella, y si un mensaje no se puede enviar, lo ves enseguida.",
        highlights: [
          { title: "Los mensajes largos llegan completos", text: "Los mensajes muy largos, escritos o dictados, ahora siempre llegan completos a Stella. Antes, alguno podía parecer enviado sin haber llegado." },
          { title: "«No enviado», con opción de reintentar", text: "Si un mensaje no se puede enviar, se marca como «No enviado» y puedes reintentarlo." },
        ],
        more: ["El icono de Stella de las tareas en curso se mueve todo el tiempo mientras hay tareas en marcha, esté abierta o no la lista.", "Mientras la lista de tareas está abierta, sus indicadores giratorios y trazos de actividad siguen en movimiento mientras haya tareas en curso.", "El indicador de actividad sigue visible mientras un mensaje en cola espera su turno."],
      },
      fr: {
        title: "Les longs messages arrivent toujours",
        summary: "Les longs messages, tapés ou dictés, parviennent désormais en entier à Stella, et un message qui ne peut pas être envoyé est clairement signalé.",
        highlights: [
          { title: "Les longs messages arrivent en entier", text: "Les très longs messages, tapés ou dictés, parviennent désormais toujours en entier à Stella. Avant, un message pouvait sembler envoyé sans être arrivé." },
          { title: "« Non envoyé », avec Réessayer", text: "Si un message ne peut pas être envoyé, il est marqué « Non envoyé » et vous pouvez réessayer." },
        ],
        more: ["L'icône Stella des tâches en cours reste animée tant que des tâches sont en cours, que la liste soit ouverte ou non.", "Quand la liste des tâches est ouverte, ses indicateurs et ses tracés d'activité restent animés tant que des tâches sont en cours.", "L'indicateur d'activité reste affiché pendant qu'un message en file d'attente attend son tour."],
      },
      de: {
        title: "Lange Nachrichten kommen immer an",
        summary: "Lange getippte oder diktierte Nachrichten erreichen Stella jetzt vollständig, und wenn eine Nachricht nicht gesendet werden kann, siehst du das sofort.",
        highlights: [
          { title: "Lange Nachrichten kommen durch", text: "Sehr lange getippte oder diktierte Nachrichten erreichen Stella jetzt immer vollständig. Bisher konnte eine Nachricht gesendet aussehen, ohne anzukommen." },
          { title: "„Nicht gesendet“ mit erneutem Versuch", text: "Kann eine Nachricht nicht gesendet werden, wird sie als „Nicht gesendet“ markiert und du kannst es erneut versuchen." },
        ],
        more: ["Das Stella-Symbol für laufende Aufgaben bewegt sich die ganze Zeit, während Aufgaben laufen, egal ob die Liste geöffnet ist.", "Solange die Aufgabenliste geöffnet ist, bewegen sich ihre Ladesymbole und Aktivitätslinien weiter, während Aufgaben laufen.", "Die Aktivitätsanzeige bleibt sichtbar, während eine Nachricht in der Warteschlange wartet."],
      },
      it: {
        title: "I messaggi lunghi arrivano sempre",
        summary: "I messaggi lunghi, scritti o dettati, ora arrivano interi a Stella, e se un messaggio non può essere inviato lo vedi subito.",
        highlights: [
          { title: "I messaggi lunghi arrivano interi", text: "I messaggi molto lunghi, scritti o dettati, ora arrivano sempre interi a Stella. Prima un messaggio poteva sembrare inviato senza essere arrivato." },
          { title: "“Non inviato”, con Riprova", text: "Se un messaggio non può essere inviato, viene contrassegnato come “Non inviato” e puoi riprovare." },
        ],
        more: ["L'icona di Stella per le attività in corso si muove per tutto il tempo in cui ci sono attività in corso, che l'elenco sia aperto o no.", "Quando l'elenco delle attività è aperto, i suoi indicatori e i tracciati di attività restano in movimento finché ci sono attività in corso.", "L'indicatore di attività resta visibile mentre un messaggio in coda aspetta il suo turno."],
      },
      pt: {
        title: "Mensagens longas sempre chegam",
        summary: "Mensagens longas, digitadas ou ditadas, agora chegam completas à Stella, e quando uma mensagem não pode ser enviada, você vê na hora.",
        highlights: [
          { title: "Mensagens longas chegam completas", text: "Mensagens muito longas, digitadas ou ditadas, agora sempre chegam completas à Stella. Antes, uma delas podia parecer enviada sem ter chegado." },
          { title: "“Não enviada”, com opção de tentar novamente", text: "Se uma mensagem não puder ser enviada, ela é marcada como “Não enviada” e você pode tentar novamente." },
        ],
        more: ["O ícone da Stella das tarefas em andamento se move o tempo todo enquanto há tarefas em andamento, com a lista aberta ou não.", "Com a lista de tarefas aberta, os indicadores giratórios e os traços de atividade continuam em movimento enquanto houver tarefas em andamento.", "O indicador de atividade continua visível enquanto uma mensagem na fila espera a vez."],
      },
      nl: {
        title: "Lange berichten komen altijd aan",
        summary: "Lange getypte of gedicteerde berichten komen nu volledig bij Stella aan, en als een bericht niet verzonden kan worden, zie je dat meteen.",
        highlights: [
          { title: "Lange berichten komen door", text: "Heel lange getypte of gedicteerde berichten komen nu altijd volledig bij Stella aan. Eerder kon een bericht verzonden lijken zonder aan te komen." },
          { title: "‘Niet verzonden’, met opnieuw proberen", text: "Kan een bericht niet worden verzonden, dan staat er ‘Niet verzonden’ bij en kun je het opnieuw proberen." },
        ],
        more: ["Het Stella-pictogram voor lopende taken beweegt de hele tijd dat er taken bezig zijn, of de lijst nu open is of niet.", "Zolang de takenlijst open is, blijven de draaiende indicatoren en activiteitslijnen bewegen terwijl er taken lopen.", "De activiteitsindicator blijft zichtbaar terwijl een bericht in de wachtrij op zijn beurt wacht."],
      },
      ru: {
        title: "Длинные сообщения всегда доходят",
        summary: "Длинные набранные или надиктованные сообщения теперь доходят до Stella целиком, а если сообщение не удалось отправить, это сразу видно.",
        highlights: [
          { title: "Длинные сообщения доходят целиком", text: "Очень длинные набранные или надиктованные сообщения теперь всегда доходят до Stella целиком. Раньше сообщение могло выглядеть отправленным, но не дойти." },
          { title: "«Не отправлено» и кнопка «Повторить»", text: "Если сообщение не удаётся отправить, оно помечается как «Не отправлено», и можно попробовать ещё раз." },
        ],
        more: ["Значок Stella для текущих задач движется всё время, пока выполняются задачи, открыт список или нет.", "Пока список задач открыт, его индикаторы и линии активности продолжают двигаться, пока выполняются задачи.", "Индикатор работы не пропадает, пока сообщение в очереди ждёт своей очереди на обработку."],
      },
      ja: {
        title: "長いメッセージも必ず届くように",
        summary: "長い入力や音声入力のメッセージが、最後まで Stella に届くようになりました。送信できなかったときは、はっきり表示されます。",
        highlights: [
          { title: "長いメッセージも最後まで届く", text: "とても長い入力や音声入力のメッセージも、必ず全文が Stella に届くようになりました。以前は、送信済みに見えても届いていないことがありました。" },
          { title: "「未送信」と再試行", text: "メッセージを送信できないときは「未送信」と表示され、再試行できます。" },
        ],
        more: ["実行中のタスクを示す Stella のアイコンは、一覧を開いているかどうかにかかわらず、タスクの進行中ずっと動きます。", "タスク一覧を開いている間は、タスクが実行中であるかぎり、スピナーとアクティビティの線が動き続けます。", "順番待ちのメッセージがある間も、作業中の表示が消えなくなりました。"],
      },
      "zh-Hans": {
        title: "长消息总能送达",
        summary: "无论是输入还是语音听写的长消息，现在都会完整送达 Stella；如果消息发不出去，也会清楚地提示。",
        highlights: [
          { title: "长消息完整送达", text: "很长的输入或听写消息现在总会完整送达 Stella。以前，有的消息看起来已发送，实际上却没有送达。" },
          { title: "显示“未发送”，可以重试", text: "如果消息无法发送，会标记为“未发送”，你可以重试。" },
        ],
        more: ["无论列表是否打开，只要有任务在进行，表示运行中任务的 Stella 图标就会一直保持动态。", "任务列表打开时，只要还有任务在运行，其中的加载图标和活动轨迹就会一直保持动态。", "排队的消息等待处理时，工作指示会一直显示。"],
      },
      "zh-Hant": {
        title: "長訊息一定會送達",
        summary: "無論是輸入還是語音聽寫的長訊息，現在都會完整送達 Stella；如果訊息傳不出去，也會清楚提示。",
        highlights: [
          { title: "長訊息完整送達", text: "很長的輸入或聽寫訊息現在一定會完整送達 Stella。以前，有的訊息看起來已傳送，實際上卻沒有送達。" },
          { title: "顯示「未傳送」，可以重試", text: "如果訊息無法傳送，會標示為「未傳送」，你可以重試。" },
        ],
        more: ["無論列表是否開啟，只要有任務在進行，代表執行中任務的 Stella 圖示就會持續動態顯示。", "任務列表開啟時，只要還有任務在執行，其中的載入圖示和活動軌跡就會持續動態顯示。", "排隊的訊息等待處理時，工作指示會持續顯示。"],
      },
      ko: {
        title: "긴 메시지도 항상 전달됩니다",
        summary: "길게 입력하거나 받아쓴 메시지가 이제 Stella에게 온전히 전달되고, 보낼 수 없는 메시지는 바로 알 수 있습니다.",
        highlights: [
          { title: "긴 메시지가 온전히 전달됩니다", text: "아주 길게 입력하거나 받아쓴 메시지도 이제 항상 Stella에게 온전히 전달됩니다. 이전에는 보낸 것처럼 보여도 전달되지 않는 경우가 있었습니다." },
          { title: "‘전송 안 됨’ 표시와 다시 시도", text: "메시지를 보낼 수 없으면 ‘전송 안 됨’으로 표시되고, 다시 시도할 수 있습니다." },
        ],
        more: ["실행 중인 작업을 나타내는 Stella 아이콘은 목록이 열려 있든 아니든 작업이 진행되는 내내 움직입니다.", "작업 목록이 열려 있는 동안에는 작업이 실행되는 한 로딩 표시와 활동 선이 계속 움직입니다.", "대기 중인 메시지가 차례를 기다리는 동안에도 작업 표시가 계속 켜져 있습니다."],
      },
      pl: {
        title: "Długie wiadomości zawsze docierają",
        summary: "Długie wiadomości, wpisane lub podyktowane, docierają teraz do Stelli w całości, a jeśli wiadomości nie da się wysłać, od razu to widać.",
        highlights: [
          { title: "Długie wiadomości docierają w całości", text: "Bardzo długie wiadomości, wpisane lub podyktowane, docierają teraz do Stelli zawsze w całości. Wcześniej wiadomość mogła wyglądać na wysłaną, choć nie dotarła." },
          { title: "„Nie wysłano” z możliwością ponowienia", text: "Jeśli wiadomości nie da się wysłać, zostaje oznaczona „Nie wysłano” i możesz spróbować ponownie." },
        ],
        more: ["Ikona Stelli przy trwających zadaniach porusza się przez cały czas ich trwania, niezależnie od tego, czy lista jest otwarta.", "Gdy lista zadań jest otwarta, jej wskaźniki i ślady aktywności poruszają się tak długo, jak długo trwają zadania.", "Wskaźnik pracy pozostaje widoczny, gdy wiadomość w kolejce czeka na swoją kolej."],
      },
      sv: {
        title: "Långa meddelanden kommer alltid fram",
        summary: "Långa skrivna eller dikterade meddelanden når nu Stella i sin helhet, och om ett meddelande inte kan skickas syns det direkt.",
        highlights: [
          { title: "Långa meddelanden kommer fram", text: "Mycket långa skrivna eller dikterade meddelanden når nu alltid Stella i sin helhet. Tidigare kunde ett meddelande se skickat ut utan att ha kommit fram." },
          { title: "”Inte skickat”, med nytt försök", text: "Om ett meddelande inte kan skickas markeras det ”Inte skickat” och du kan försöka igen." },
        ],
        more: ["Stella-ikonen för pågående uppgifter rör sig hela tiden medan uppgifter pågår, oavsett om listan är öppen.", "När uppgiftslistan är öppen fortsätter dess snurror och aktivitetsspår att röra sig så länge uppgifter körs.", "Aktivitetsindikatorn syns hela tiden medan ett köat meddelande väntar på sin tur."],
      },
      nb: {
        title: "Lange meldinger kommer alltid fram",
        summary: "Lange skrevne eller dikterte meldinger når nå Stella i sin helhet, og hvis en melding ikke kan sendes, ser du det med en gang.",
        highlights: [
          { title: "Lange meldinger kommer fram", text: "Veldig lange skrevne eller dikterte meldinger når nå alltid Stella i sin helhet. Før kunne en melding se sendt ut uten å ha kommet fram." },
          { title: "«Ikke sendt», med nytt forsøk", text: "Hvis en melding ikke kan sendes, merkes den «Ikke sendt», og du kan prøve igjen." },
        ],
        more: ["Stella-ikonet for pågående oppgaver beveger seg hele tiden mens oppgaver pågår, enten listen er åpen eller ikke.", "Når oppgavelisten er åpen, fortsetter spinnerne og aktivitetssporene å bevege seg så lenge oppgaver kjører.", "Aktivitetsindikatoren vises hele tiden mens en melding i kø venter på tur."],
      },
      da: {
        title: "Lange beskeder når altid frem",
        summary: "Lange skrevne eller dikterede beskeder når nu frem til Stella i deres helhed, og hvis en besked ikke kan sendes, kan du se det med det samme.",
        highlights: [
          { title: "Lange beskeder når frem", text: "Meget lange skrevne eller dikterede beskeder når nu altid frem til Stella i deres helhed. Før kunne en besked se sendt ud uden at være nået frem." },
          { title: "„Ikke sendt“ med nyt forsøg", text: "Hvis en besked ikke kan sendes, markeres den „Ikke sendt“, og du kan prøve igen." },
        ],
        more: ["Stella-ikonet for igangværende opgaver bevæger sig hele tiden, mens opgaver er i gang, uanset om listen er åben.", "Når opgavelisten er åben, bliver dens spinnere og aktivitetsspor ved med at bevæge sig, så længe opgaver kører.", "Aktivitetsindikatoren bliver vist, mens en besked i kø venter på sin tur."],
      },
      fi: {
        title: "Pitkät viestit menevät aina perille",
        summary: "Pitkät kirjoitetut tai sanellut viestit menevät nyt Stellalle kokonaisina, ja jos viestiä ei voi lähettää, näet sen heti.",
        highlights: [
          { title: "Pitkät viestit menevät perille", text: "Hyvin pitkät kirjoitetut tai sanellut viestit menevät nyt aina Stellalle kokonaisina. Aiemmin viesti saattoi näyttää lähetetyltä, vaikka se ei ollut mennyt perille." },
          { title: "”Ei lähetetty” ja uusi yritys", text: "Jos viestiä ei voi lähettää, se merkitään ”Ei lähetetty” ja voit yrittää uudelleen." },
        ],
        more: ["Käynnissä olevien tehtävien Stella-kuvake liikkuu koko ajan tehtävien ollessa käynnissä, oli luettelo auki tai ei.", "Kun tehtäväluettelo on auki, sen latausmerkit ja toimintajäljet liikkuvat niin kauan kuin tehtäviä on käynnissä.", "Toimintailmaisin pysyy näkyvissä, kun jonossa oleva viesti odottaa vuoroaan."],
      },
      cs: {
        title: "Dlouhé zprávy vždy dorazí",
        summary: "Dlouhé psané nebo diktované zprávy teď ke Stelle dorazí celé, a když zprávu nejde odeslat, hned to uvidíte.",
        highlights: [
          { title: "Dlouhé zprávy dorazí celé", text: "Velmi dlouhé psané nebo diktované zprávy teď ke Stelle vždy dorazí celé. Dříve mohla zpráva vypadat jako odeslaná, i když nedorazila." },
          { title: "„Neodesláno“ s možností zkusit to znovu", text: "Když zprávu nejde odeslat, označí se „Neodesláno“ a můžete to zkusit znovu." },
        ],
        more: ["Ikona Stelly u probíhajících úkolů se hýbe po celou dobu, kdy úkoly běží, ať je seznam otevřený, nebo ne.", "Když je seznam úkolů otevřený, jeho točící se ukazatele a stopy aktivity se hýbou, dokud úkoly běží.", "Ukazatel činnosti zůstává vidět, dokud zpráva ve frontě čeká na svou řadu."],
      },
      el: {
        title: "Τα μεγάλα μηνύματα φτάνουν πάντα",
        summary: "Τα μεγάλα μηνύματα, πληκτρολογημένα ή υπαγορευμένα, φτάνουν πλέον ολόκληρα στη Stella, και αν ένα μήνυμα δεν μπορεί να σταλεί, το βλέπετε αμέσως.",
        highlights: [
          { title: "Τα μεγάλα μηνύματα φτάνουν ολόκληρα", text: "Τα πολύ μεγάλα μηνύματα, πληκτρολογημένα ή υπαγορευμένα, φτάνουν πλέον πάντα ολόκληρα στη Stella. Πριν, ένα μήνυμα μπορούσε να φαίνεται σταλμένο χωρίς να έχει φτάσει." },
          { title: "«Δεν στάλθηκε», με νέα δοκιμή", text: "Αν ένα μήνυμα δεν μπορεί να σταλεί, επισημαίνεται ως «Δεν στάλθηκε» και μπορείτε να δοκιμάσετε ξανά." },
        ],
        more: ["Το εικονίδιο της Stella για τις τρέχουσες εργασίες κινείται όλη την ώρα που εκτελούνται εργασίες, είτε η λίστα είναι ανοιχτή είτε όχι.", "Όσο η λίστα εργασιών είναι ανοιχτή, οι ενδείξεις φόρτωσης και τα ίχνη δραστηριότητας συνεχίζουν να κινούνται για όσο εκτελούνται εργασίες.", "Η ένδειξη εργασίας παραμένει ορατή όσο ένα μήνυμα στην ουρά περιμένει τη σειρά του."],
      },
      tr: {
        title: "Uzun mesajlar her zaman ulaşıyor",
        summary: "Yazılan veya dikte edilen uzun mesajlar artık Stella'ya eksiksiz ulaşıyor; gönderilemeyen bir mesaj da açıkça belirtiliyor.",
        highlights: [
          { title: "Uzun mesajlar eksiksiz ulaşıyor", text: "Yazılan veya dikte edilen çok uzun mesajlar artık Stella'ya her zaman eksiksiz ulaşıyor. Önceden bir mesaj ulaşmadığı hâlde gönderilmiş gibi görünebiliyordu." },
          { title: "“Gönderilmedi” ve tekrar deneme", text: "Bir mesaj gönderilemezse “Gönderilmedi” olarak işaretlenir ve tekrar deneyebilirsiniz." },
        ],
        more: ["Çalışan görevleri gösteren Stella simgesi, liste açık olsun ya da olmasın, görevler sürdükçe hareket ediyor.", "Görev listesi açıkken, görevler çalıştığı sürece dönen göstergeler ve etkinlik izleri hareket etmeye devam ediyor.", "Sıradaki bir mesaj beklerken çalışma göstergesi görünür kalıyor."],
      },
      ro: {
        title: "Mesajele lungi ajung mereu",
        summary: "Mesajele lungi, scrise sau dictate, ajung acum complet la Stella, iar dacă un mesaj nu poate fi trimis, vezi imediat.",
        highlights: [
          { title: "Mesajele lungi ajung complet", text: "Mesajele foarte lungi, scrise sau dictate, ajung acum mereu complet la Stella. Înainte, un mesaj putea părea trimis fără să fi ajuns." },
          { title: "„Netrimis”, cu reîncercare", text: "Dacă un mesaj nu poate fi trimis, este marcat „Netrimis” și poți încerca din nou." },
        ],
        more: ["Pictograma Stella pentru sarcinile în curs se mișcă tot timpul cât sunt sarcini în desfășurare, indiferent dacă lista este deschisă.", "Cât timp lista de sarcini este deschisă, indicatoarele și urmele de activitate continuă să se miște atâta vreme cât rulează sarcini.", "Indicatorul de activitate rămâne vizibil cât timp un mesaj din coadă își așteaptă rândul."],
      },
      hu: {
        title: "A hosszú üzenetek mindig megérkeznek",
        summary: "A hosszú, begépelt vagy diktált üzenetek mostantól teljes egészében eljutnak Stellához, és ha egy üzenetet nem lehet elküldeni, azt rögtön látod.",
        highlights: [
          { title: "A hosszú üzenetek célba érnek", text: "A nagyon hosszú, begépelt vagy diktált üzenetek mostantól mindig teljes egészében eljutnak Stellához. Korábban egy üzenet elküldöttnek tűnhetett akkor is, ha nem érkezett meg." },
          { title: "„Nincs elküldve”, újrapróbálással", text: "Ha egy üzenetet nem lehet elküldeni, „Nincs elküldve” jelölést kap, és újra megpróbálhatod." },
        ],
        more: ["A futó feladatokat jelző Stella-ikon végig mozog, amíg feladatok vannak folyamatban, akár nyitva van a lista, akár nem.", "Amíg a feladatlista nyitva van, a pörgő jelzők és a tevékenységvonalak mozgásban maradnak, ameddig feladatok futnak.", "A munkajelző látható marad, amíg egy sorban álló üzenet a sorára vár."],
      },
      ar: {
        title: "الرسائل الطويلة تصل دائمًا",
        summary: "تصل الرسائل الطويلة، المكتوبة أو المُملاة، إلى Stella كاملةً الآن، وإذا تعذّر إرسال رسالة فسترى ذلك فورًا.",
        highlights: [
          { title: "الرسائل الطويلة تصل كاملة", text: "تصل الرسائل الطويلة جدًا، المكتوبة أو المُملاة، إلى Stella كاملةً دائمًا. في السابق، كان من الممكن أن تبدو الرسالة مُرسلة دون أن تصل." },
          { title: "«لم تُرسل» مع إعادة المحاولة", text: "إذا تعذّر إرسال رسالة، تظهر عليها علامة «لم تُرسل» ويمكنك إعادة المحاولة." },
        ],
        more: ["تتحرك أيقونة Stella الخاصة بالمهام الجارية طوال فترة تنفيذ المهام، سواء أكانت القائمة مفتوحة أم لا.", "عندما تكون قائمة المهام مفتوحة، تستمر مؤشرات التحميل وخطوط النشاط في الحركة ما دامت هناك مهام قيد التشغيل.", "يبقى مؤشر العمل ظاهرًا بينما تنتظر رسالة في قائمة الانتظار دورها."],
      },
      hi: {
        title: "लंबे संदेश हमेशा पहुँचते हैं",
        summary: "टाइप किए या बोलकर लिखवाए गए लंबे संदेश अब Stella तक पूरे पहुँचते हैं, और कोई संदेश न भेजा जा सके तो यह साफ़ दिखता है।",
        highlights: [
          { title: "लंबे संदेश पूरे पहुँचते हैं", text: "टाइप किए या बोलकर लिखवाए गए बहुत लंबे संदेश अब हमेशा Stella तक पूरे पहुँचते हैं। पहले कोई संदेश बिना पहुँचे भी भेजा हुआ दिख सकता था।" },
          { title: "“नहीं भेजा गया”, फिर से कोशिश के साथ", text: "अगर कोई संदेश नहीं भेजा जा सका, तो उस पर “नहीं भेजा गया” लिखा आता है और आप फिर कोशिश कर सकते हैं।" },
        ],
        more: ["चल रहे कार्यों वाला Stella आइकन कार्यों के दौरान पूरे समय हिलता रहता है, चाहे सूची खुली हो या नहीं।", "कार्य सूची खुली रहने पर, जब तक कार्य चलते हैं, उसके स्पिनर और गतिविधि की रेखाएँ चलती रहती हैं।", "कतार में लगा संदेश जब अपनी बारी का इंतज़ार करता है, तब भी काम चलने का संकेत दिखता रहता है।"],
      },
      id: {
        title: "Pesan panjang selalu sampai",
        summary: "Pesan panjang yang diketik atau didikte kini sampai ke Stella secara utuh, dan pesan yang tidak bisa dikirim langsung terlihat.",
        highlights: [
          { title: "Pesan panjang sampai utuh", text: "Pesan yang sangat panjang, diketik atau didikte, kini selalu sampai ke Stella secara utuh. Sebelumnya, pesan bisa tampak terkirim padahal tidak sampai." },
          { title: "“Tidak terkirim”, dengan opsi coba lagi", text: "Jika pesan tidak bisa dikirim, pesan itu ditandai “Tidak terkirim” dan Anda bisa mencoba lagi." },
        ],
        more: ["Ikon Stella untuk tugas yang berjalan terus bergerak selama tugas berlangsung, baik daftarnya terbuka maupun tidak.", "Selama daftar tugas terbuka, indikator putar dan jejak aktivitasnya terus bergerak selama masih ada tugas yang berjalan.", "Indikator kerja tetap tampil selama pesan dalam antrean menunggu giliran."],
      },
      vi: {
        title: "Tin nhắn dài luôn đến nơi",
        summary: "Tin nhắn dài, dù gõ hay đọc, giờ đến với Stella đầy đủ, và nếu tin nhắn không gửi được, bạn sẽ thấy ngay.",
        highlights: [
          { title: "Tin nhắn dài đến đầy đủ", text: "Những tin nhắn rất dài, dù gõ hay đọc, giờ luôn đến với Stella đầy đủ. Trước đây, có tin trông như đã gửi nhưng thực ra không đến nơi." },
          { title: "“Chưa gửi”, kèm nút thử lại", text: "Nếu không gửi được, tin nhắn được đánh dấu “Chưa gửi” và bạn có thể thử lại." },
        ],
        more: ["Biểu tượng Stella cho các tác vụ đang chạy chuyển động suốt thời gian tác vụ diễn ra, dù danh sách có mở hay không.", "Khi danh sách tác vụ đang mở, các biểu tượng xoay và vệt hoạt động tiếp tục chuyển động chừng nào tác vụ còn chạy.", "Chỉ báo đang làm việc vẫn hiển thị trong khi tin nhắn trong hàng đợi chờ đến lượt."],
      },
      th: {
        title: "ข้อความยาวส่งถึงเสมอ",
        summary: "ข้อความยาวที่พิมพ์หรือพูดให้จดจะไปถึง Stella ครบถ้วน และหากส่งข้อความไม่ได้ คุณจะเห็นทันที",
        highlights: [
          { title: "ข้อความยาวส่งถึงครบถ้วน", text: "ข้อความที่ยาวมาก ไม่ว่าจะพิมพ์หรือพูดให้จด จะไปถึง Stella ครบถ้วนเสมอ ก่อนหน้านี้บางข้อความอาจดูเหมือนส่งแล้วแต่ไปไม่ถึง" },
          { title: "“ยังไม่ได้ส่ง” พร้อมลองอีกครั้ง", text: "หากส่งข้อความไม่ได้ ข้อความนั้นจะมีเครื่องหมาย “ยังไม่ได้ส่ง” และคุณลองอีกครั้งได้" },
        ],
        more: ["ไอคอน Stella ของงานที่กำลังทำงานจะเคลื่อนไหวตลอดเวลาที่มีงานดำเนินอยู่ ไม่ว่าจะเปิดรายการไว้หรือไม่", "เมื่อเปิดรายการงานอยู่ ตัวหมุนและเส้นแสดงกิจกรรมจะเคลื่อนไหวต่อไปตราบใดที่ยังมีงานทำงานอยู่", "ตัวบอกสถานะการทำงานจะแสดงต่อเนื่องระหว่างที่ข้อความในคิวรอถึงลำดับ"],
      },
      he: {
        title: "הודעות ארוכות תמיד מגיעות",
        summary: "הודעות ארוכות, שהוקלדו או הוכתבו, מגיעות עכשיו ל-Stella במלואן, ואם אי אפשר לשלוח הודעה, רואים זאת מיד.",
        highlights: [
          { title: "הודעות ארוכות מגיעות במלואן", text: "הודעות ארוכות מאוד, שהוקלדו או הוכתבו, מגיעות עכשיו תמיד ל-Stella במלואן. בעבר הודעה יכלה להיראות כאילו נשלחה בלי שהגיעה." },
          { title: "„לא נשלחה”, עם ניסיון חוזר", text: "אם אי אפשר לשלוח הודעה, היא מסומנת „לא נשלחה” ואפשר לנסות שוב." },
        ],
        more: ["סמל Stella של המשימות הפעילות נע כל הזמן בזמן שמשימות מתבצעות, בין שהרשימה פתוחה ובין שלא.", "כשרשימת המשימות פתוחה, מחווני הטעינה ועקבות הפעילות ממשיכים לנוע כל עוד משימות פועלות.", "מחוון הפעילות נשאר גלוי בזמן שהודעה בתור ממתינה לתורה."],
      },
    },
  },
  {
    date: "2026-12-15",
    release: 111,
    at: "2026-12-15T15:08:59.523Z",
    title: "Steadier agents, calmer on battery",
    summary: "Cloud agents recover instead of getting stuck, Stella rests when nothing is changing, and new Views and games are checked more carefully.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      { title: "Cloud agents that recover", text: "When a cloud agent's workspace stops responding, the agent now recovers instead of getting stuck. A full disk no longer blocks cleanup, false failure notices are rarer, and a busy agent no longer holds up messages from others." },
      { title: "Calmer on battery", text: "Status indicators and the task list rest when nothing is changing, so Stella uses less power and graphics while tasks run in the background." },
      { title: "Better-checked Views and games", text: "Stella checks new Views and games more strictly. Layouts that run off the side and games that draw nothing are caught and fixed before saving, and if one still isn't right, Stella tells you." },
    ],
    more: [
      "Fixed a crash that could happen when you came back to Stella after leaving it open for a few minutes with a game or 3D preview in the chat.",
      "Opening a chat after being away no longer shows a gap or a nearly empty chat while older messages load; what you could see stays put.",
      "Text and typing look smoother, and scrolling stays steady when content folds open or changes size.",
      "Tab moves between controls properly.",
      "Wrapped table rows and rounded corners are drawn correctly.",
      "Window handling improvements on Mac and Linux.",
    ],
    translations: {
      es: {
        title: "Agentes más estables y menos batería",
        summary: "Los agentes en la nube se recuperan en lugar de quedarse atascados, Stella descansa cuando nada cambia y las nuevas vistas y juegos se revisan con más cuidado.",
        highlights: [
          { title: "Agentes en la nube que se recuperan", text: "Cuando el espacio de trabajo de un agente en la nube deja de responder, el agente ahora se recupera en lugar de quedarse atascado. Un disco lleno ya no impide la limpieza, los avisos de fallo falsos son menos frecuentes y un agente ocupado ya no retiene los mensajes de los demás." },
          { title: "Menos consumo de batería", text: "Los indicadores de estado y la lista de tareas descansan cuando nada cambia, así que Stella usa menos energía y gráficos mientras las tareas se ejecutan en segundo plano." },
          { title: "Vistas y juegos mejor revisados", text: "Stella revisa las nuevas vistas y juegos con más rigor. Los diseños que se salen por un lado y los juegos que no dibujan nada se detectan y se arreglan antes de guardarlos, y si alguno aún no está bien, Stella te lo dice." },
        ],
        more: [
          "Se corrigió un cierre inesperado que podía ocurrir al volver a Stella tras dejarla abierta unos minutos con un juego o una vista previa 3D en el chat.",
          "Al abrir un chat después de un tiempo fuera ya no aparece un hueco ni un chat casi vacío mientras cargan los mensajes anteriores; lo que veías se queda en su sitio.",
          "El texto y la escritura se ven más fluidos, y el desplazamiento se mantiene estable cuando el contenido se pliega, se despliega o cambia de tamaño.",
          "La tecla Tab pasa de un control a otro correctamente.",
          "Las filas de tabla con varias líneas y las esquinas redondeadas se dibujan correctamente.",
          "Mejoras en el manejo de ventanas en Mac y Linux.",
        ],
      },
      fr: {
        title: "Des agents plus stables, moins de batterie",
        summary: "Les agents dans le cloud se rétablissent au lieu de rester bloqués, Stella se met au repos quand rien ne change, et les nouvelles vues et les jeux sont vérifiés plus soigneusement.",
        highlights: [
          { title: "Des agents cloud qui se rétablissent", text: "Quand l'espace de travail d'un agent dans le cloud ne répond plus, l'agent se rétablit désormais au lieu de rester bloqué. Un disque plein n'empêche plus le nettoyage, les fausses alertes d'échec sont plus rares, et un agent occupé ne retient plus les messages des autres." },
          { title: "Plus économe en batterie", text: "Les indicateurs d'état et la liste des tâches se mettent au repos quand rien ne change : Stella consomme moins d'énergie et de ressources graphiques pendant que les tâches tournent en arrière-plan." },
          { title: "Des vues et des jeux mieux vérifiés", text: "Stella vérifie plus strictement les nouvelles vues et les jeux. Les mises en page qui débordent sur le côté et les jeux qui n'affichent rien sont repérés et corrigés avant l'enregistrement, et si l'un d'eux ne va toujours pas, Stella vous le dit." },
        ],
        more: [
          "Correction d'un plantage qui pouvait survenir quand vous reveniez à Stella après l'avoir laissée ouverte quelques minutes avec un jeu ou un aperçu 3D dans la conversation.",
          "Quand vous rouvrez une conversation après une absence, plus de trou ni de conversation presque vide pendant le chargement des anciens messages : ce qui était affiché reste en place.",
          "Le texte et la saisie sont plus fluides, et le défilement reste stable quand du contenu se replie, se déplie ou change de taille.",
          "La touche Tab passe correctement d'une commande à l'autre.",
          "Les lignes de tableau sur plusieurs lignes et les coins arrondis s'affichent correctement.",
          "Améliorations de la gestion des fenêtres sur Mac et Linux.",
        ],
      },
      de: {
        title: "Stabilere Agenten, schonender für den Akku",
        summary: "Cloud-Agenten erholen sich, statt hängen zu bleiben, Stella ruht, wenn sich nichts ändert, und neue Ansichten und Spiele werden gründlicher geprüft.",
        highlights: [
          { title: "Cloud-Agenten, die sich erholen", text: "Wenn der Arbeitsbereich eines Cloud-Agenten nicht mehr antwortet, erholt sich der Agent jetzt, statt hängen zu bleiben. Eine volle Festplatte blockiert das Aufräumen nicht mehr, falsche Fehlermeldungen sind seltener, und ein beschäftigter Agent hält keine Nachrichten von anderen mehr auf." },
          { title: "Schonender für den Akku", text: "Statusanzeigen und die Aufgabenliste ruhen, wenn sich nichts ändert. So braucht Stella weniger Strom und Grafikleistung, während Aufgaben im Hintergrund laufen." },
          { title: "Gründlicher geprüfte Ansichten und Spiele", text: "Stella prüft neue Ansichten und Spiele strenger. Layouts, die seitlich überlaufen, und Spiele, die nichts anzeigen, werden vor dem Speichern erkannt und behoben, und wenn eins trotzdem nicht stimmt, sagt Stella es dir." },
        ],
        more: [
          "Ein Absturz ist behoben, der auftreten konnte, wenn du zu Stella zurückkamst, nachdem sie ein paar Minuten mit einem Spiel oder einer 3D-Vorschau im Chat offen war.",
          "Wenn du nach einer Weile einen Chat öffnest, gibt es keine Lücke und keinen fast leeren Chat mehr, während ältere Nachrichten nachladen; was du gesehen hast, bleibt stehen.",
          "Text und Tippen wirken flüssiger, und das Scrollen bleibt ruhig, wenn Inhalte auf- oder zuklappen oder ihre Größe ändern.",
          "Mit der Tab-Taste springst du richtig von einem Bedienelement zum nächsten.",
          "Umbrochene Tabellenzeilen und abgerundete Ecken werden richtig gezeichnet.",
          "Verbesserte Fensterverwaltung auf Mac und Linux.",
        ],
      },
      it: {
        title: "Agenti più stabili, meno batteria",
        summary: "Gli agenti nel cloud si riprendono invece di bloccarsi, Stella si mette a riposo quando non cambia nulla e le nuove viste e i giochi vengono controllati con più cura.",
        highlights: [
          { title: "Agenti nel cloud che si riprendono", text: "Quando lo spazio di lavoro di un agente nel cloud smette di rispondere, ora l'agente si riprende invece di bloccarsi. Un disco pieno non impedisce più la pulizia, i falsi avvisi di errore sono più rari e un agente occupato non trattiene più i messaggi degli altri." },
          { title: "Più leggera sulla batteria", text: "Gli indicatori di stato e l'elenco delle attività restano a riposo quando non cambia nulla, così Stella usa meno energia e meno grafica mentre le attività girano in background." },
          { title: "Viste e giochi controllati meglio", text: "Stella controlla le nuove viste e i giochi in modo più rigoroso. I layout che escono di lato e i giochi che non disegnano nulla vengono individuati e sistemati prima del salvataggio, e se qualcosa ancora non va, Stella te lo dice." },
        ],
        more: [
          "Risolto un arresto anomalo che poteva verificarsi quando tornavi su Stella dopo averla lasciata aperta per qualche minuto con un gioco o un'anteprima 3D nella chat.",
          "Quando riapri una chat dopo un po' di tempo non compaiono più vuoti né una chat quasi vuota mentre si caricano i messaggi precedenti: ciò che vedevi resta al suo posto.",
          "Il testo e la digitazione sono più fluidi, e lo scorrimento resta stabile quando i contenuti si aprono, si chiudono o cambiano dimensione.",
          "Il tasto Tab passa correttamente da un controllo all'altro.",
          "Le righe di tabella su più righe e gli angoli arrotondati vengono disegnati correttamente.",
          "Miglioramenti nella gestione delle finestre su Mac e Linux.",
        ],
      },
      pt: {
        title: "Agentes mais estáveis, menos bateria",
        summary: "Os agentes na nuvem se recuperam em vez de travar, a Stella descansa quando nada muda, e as novas vistas e jogos são conferidos com mais cuidado.",
        highlights: [
          { title: "Agentes na nuvem que se recuperam", text: "Quando o espaço de trabalho de um agente na nuvem para de responder, o agente agora se recupera em vez de travar. Um disco cheio não impede mais a limpeza, avisos falsos de falha ficaram mais raros, e um agente ocupado não segura mais as mensagens dos outros." },
          { title: "Mais leve na bateria", text: "Os indicadores de status e a lista de tarefas descansam quando nada muda, então a Stella usa menos energia e menos gráficos enquanto as tarefas rodam em segundo plano." },
          { title: "Vistas e jogos mais bem conferidos", text: "A Stella confere as novas vistas e jogos com mais rigor. Layouts que vazam pela lateral e jogos que não desenham nada são detectados e corrigidos antes de salvar, e se algum ainda não estiver certo, a Stella avisa você." },
        ],
        more: [
          "Corrigida uma falha que podia fechar a Stella quando você voltava depois de deixá-la aberta por alguns minutos com um jogo ou uma prévia 3D na conversa.",
          "Abrir uma conversa depois de um tempo fora não mostra mais um vazio nem uma conversa quase vazia enquanto as mensagens antigas carregam; o que você via continua no lugar.",
          "Texto e digitação ficaram mais suaves, e a rolagem continua estável quando o conteúdo se expande, se recolhe ou muda de tamanho.",
          "A tecla Tab passa de um controle para o outro corretamente.",
          "Linhas de tabela com quebra de texto e cantos arredondados são desenhados corretamente.",
          "Melhorias no gerenciamento de janelas no Mac e no Linux.",
        ],
      },
      nl: {
        title: "Stabielere agents, zuiniger met je batterij",
        summary: "Cloudagents herstellen zich in plaats van vast te lopen, Stella rust als er niets verandert, en nieuwe weergaven en games worden zorgvuldiger gecontroleerd.",
        highlights: [
          { title: "Cloudagents die zich herstellen", text: "Als de werkruimte van een cloudagent niet meer reageert, herstelt de agent zich nu in plaats van vast te lopen. Een volle schijf houdt het opruimen niet meer tegen, onterechte foutmeldingen komen minder vaak voor, en een drukke agent houdt berichten van anderen niet meer op." },
          { title: "Zuiniger met je batterij", text: "Statusindicatoren en de takenlijst rusten als er niets verandert, zodat Stella minder stroom en grafische kracht gebruikt terwijl taken op de achtergrond lopen." },
          { title: "Beter gecontroleerde weergaven en games", text: "Stella controleert nieuwe weergaven en games strenger. Indelingen die aan de zijkant buiten beeld lopen en games die niets tekenen, worden vóór het opslaan opgemerkt en opgelost, en als er dan nog iets niet klopt, zegt Stella dat." },
        ],
        more: [
          "Een crash opgelost die kon optreden als je terugkwam bij Stella nadat je de app een paar minuten open had laten staan met een game of 3D-voorbeeld in de chat.",
          "Als je na een tijdje een chat opent, zie je geen gat of bijna lege chat meer terwijl oudere berichten laden; wat je zag, blijft staan.",
          "Tekst en typen voelen soepeler, en scrollen blijft rustig als inhoud in- of uitklapt of van grootte verandert.",
          "Met Tab ga je netjes van het ene bedieningselement naar het volgende.",
          "Tabelrijen met afgebroken tekst en afgeronde hoeken worden goed getekend.",
          "Verbeterd vensterbeheer op Mac en Linux.",
        ],
      },
      ru: {
        title: "Надёжнее агенты, бережнее к батарее",
        summary: "Облачные агенты восстанавливаются, а не зависают, Stella отдыхает, когда ничего не меняется, а новые представления и игры проверяются тщательнее.",
        highlights: [
          { title: "Облачные агенты, которые восстанавливаются", text: "Если рабочее пространство облачного агента перестаёт отвечать, агент теперь восстанавливается, а не зависает. Заполненный диск больше не мешает очистке, ложных сообщений о сбое стало меньше, а занятый агент больше не задерживает сообщения от других." },
          { title: "Бережнее к батарее", text: "Индикаторы состояния и список задач замирают, когда ничего не меняется, поэтому Stella тратит меньше энергии и ресурсов видеокарты, пока задачи работают в фоне." },
          { title: "Тщательнее проверенные представления и игры", text: "Stella строже проверяет новые представления и игры. Макеты, которые вылезают за край, и игры, которые ничего не рисуют, обнаруживаются и исправляются до сохранения, а если что-то всё равно не так, Stella об этом скажет." },
        ],
        more: [
          "Исправлен сбой, который мог произойти при возвращении в Stella, если она несколько минут оставалась открытой с игрой или 3D-превью в чате.",
          "Если открыть чат после перерыва, больше не появляется пробел или почти пустой чат, пока подгружаются старые сообщения: то, что было видно, остаётся на месте.",
          "Текст и ввод стали плавнее, а прокрутка остаётся ровной, когда содержимое сворачивается, разворачивается или меняет размер.",
          "Клавиша Tab правильно переводит фокус между элементами управления.",
          "Строки таблиц с переносом и скруглённые углы отображаются правильно.",
          "Улучшена работа с окнами на Mac и Linux.",
        ],
      },
      ja: {
        title: "より安定したエージェントと、やさしいバッテリー消費",
        summary: "クラウドエージェントは止まったままにならずに復旧し、Stella は何も変化がないときは休み、新しいビューとゲームはより丁寧にチェックされます。",
        highlights: [
          { title: "復旧するクラウドエージェント", text: "クラウドエージェントの作業環境が応答しなくなっても、エージェントは止まったままにならずに復旧するようになりました。ディスクがいっぱいでも片付けが止まらなくなり、誤った失敗通知が減り、忙しいエージェントが他からのメッセージを止めることもなくなりました。" },
          { title: "バッテリーにやさしく", text: "何も変化がないときは、ステータス表示とタスクリストが休むようになりました。タスクがバックグラウンドで動いている間も、Stella の電力とグラフィックの使用が少なくなります。" },
          { title: "しっかりチェックされたビューとゲーム", text: "Stella は新しいビューとゲームをより厳しくチェックします。横にはみ出すレイアウトや何も描画しないゲームは保存前に見つけて直し、それでもうまくいかない場合は Stella がそう伝えます。" },
        ],
        more: [
          "チャットにゲームや 3D プレビューがある状態で Stella を数分開いたままにして戻ると、クラッシュすることがある問題を修正しました。",
          "しばらく離れてからチャットを開いても、古いメッセージの読み込み中に空白やほとんど空のチャットが表示されなくなりました。見えていた内容はそのまま残ります。",
          "文字表示と入力がなめらかになり、内容が開閉したりサイズが変わったりしてもスクロールが安定します。",
          "Tab キーでコントロール間を正しく移動できます。",
          "折り返した表の行と角丸が正しく描画されます。",
          "Mac と Linux でのウィンドウ処理を改善しました。",
        ],
      },
      "zh-Hans": {
        title: "更稳定的智能体，更省电",
        summary: "云端智能体会自行恢复而不再卡住，Stella 在没有变化时会安静下来，新的视图和游戏也会得到更仔细的检查。",
        highlights: [
          { title: "会自行恢复的云端智能体", text: "当云端智能体的工作区不再响应时，智能体现在会自行恢复，而不是卡住。磁盘满了也不会再妨碍清理，误报的失败通知更少了，忙碌的智能体也不会再挡住其他人发来的消息。" },
          { title: "更省电", text: "在没有变化时，状态指示和任务列表会安静下来，因此任务在后台运行时，Stella 消耗的电量和图形资源更少。" },
          { title: "检查更严格的视图和游戏", text: "Stella 会更严格地检查新的视图和游戏。超出侧边的布局和什么都不显示的游戏会在保存前被发现并修好；如果仍有问题，Stella 会告诉你。" },
        ],
        more: [
          "修复了一个崩溃问题：聊天中有游戏或 3D 预览时，让 Stella 开着几分钟后再回来，可能会发生崩溃。",
          "离开一段时间后再打开聊天，加载较早消息时不再出现空白或几乎空的聊天；原本看到的内容会保持不动。",
          "文字显示和输入更流畅，内容展开、收起或改变大小时滚动也更平稳。",
          "按 Tab 键能正确地在控件之间切换。",
          "换行的表格行和圆角都能正确绘制。",
          "改进了 Mac 和 Linux 上的窗口处理。",
        ],
      },
      "zh-Hant": {
        title: "更穩定的代理，更省電",
        summary: "雲端代理會自行恢復而不再卡住，Stella 在沒有變化時會安靜下來，新的檢視和遊戲也會得到更仔細的檢查。",
        highlights: [
          { title: "會自行恢復的雲端代理", text: "當雲端代理的工作區不再回應時，代理現在會自行恢復，而不是卡住。磁碟滿了也不會再妨礙清理，誤報的失敗通知更少了，忙碌的代理也不會再擋住其他人傳來的訊息。" },
          { title: "更省電", text: "在沒有變化時，狀態指示和任務清單會安靜下來，因此任務在背景執行時，Stella 消耗的電量和圖形資源更少。" },
          { title: "檢查更嚴格的檢視和遊戲", text: "Stella 會更嚴格地檢查新的檢視和遊戲。超出側邊的版面和什麼都不顯示的遊戲會在儲存前被發現並修好；如果仍有問題，Stella 會告訴你。" },
        ],
        more: [
          "修正了一個當機問題：聊天中有遊戲或 3D 預覽時，讓 Stella 開著幾分鐘後再回來，可能會發生當機。",
          "離開一段時間後再開啟聊天，載入較早訊息時不再出現空白或幾乎空的聊天；原本看到的內容會保持不動。",
          "文字顯示和輸入更流暢，內容展開、收合或改變大小時捲動也更平穩。",
          "按 Tab 鍵能正確地在控制項之間切換。",
          "換行的表格列和圓角都能正確繪製。",
          "改善了 Mac 和 Linux 上的視窗處理。",
        ],
      },
      ko: {
        title: "더 안정적인 에이전트, 배터리는 더 오래",
        summary: "클라우드 에이전트가 멈춰 있지 않고 스스로 회복하고, Stella는 변화가 없을 때 쉬며, 새 뷰와 게임은 더 꼼꼼하게 확인됩니다.",
        highlights: [
          { title: "스스로 회복하는 클라우드 에이전트", text: "클라우드 에이전트의 작업 공간이 응답하지 않으면, 이제 에이전트가 멈춰 있지 않고 회복합니다. 디스크가 가득 차도 정리가 막히지 않고, 잘못된 실패 알림이 줄었으며, 바쁜 에이전트가 다른 쪽에서 온 메시지를 붙잡아 두지 않습니다." },
          { title: "배터리를 덜 쓰는 Stella", text: "변화가 없을 때는 상태 표시와 작업 목록이 쉬기 때문에, 작업이 백그라운드에서 실행되는 동안 Stella가 전력과 그래픽을 덜 사용합니다." },
          { title: "더 꼼꼼하게 확인되는 뷰와 게임", text: "Stella가 새 뷰와 게임을 더 엄격하게 확인합니다. 옆으로 넘치는 레이아웃과 아무것도 그리지 않는 게임은 저장 전에 찾아서 고치고, 그래도 제대로 되지 않으면 Stella가 알려 줍니다." },
        ],
        more: [
          "채팅에 게임이나 3D 미리보기가 있는 상태로 Stella를 몇 분 동안 열어 두었다가 돌아오면 앱이 갑자기 종료될 수 있던 문제를 고쳤습니다.",
          "한동안 자리를 비운 뒤 채팅을 열어도 이전 메시지를 불러오는 동안 빈칸이나 거의 비어 있는 채팅이 보이지 않습니다. 보이던 내용은 그대로 유지됩니다.",
          "글자 표시와 입력이 더 부드러워졌고, 내용이 접히거나 펼쳐지거나 크기가 바뀌어도 스크롤이 흔들리지 않습니다.",
          "Tab 키로 컨트롤 사이를 제대로 이동할 수 있습니다.",
          "줄바꿈된 표 행과 둥근 모서리가 올바르게 그려집니다.",
          "Mac과 Linux에서 창 처리가 개선되었습니다.",
        ],
      },
      pl: {
        title: "Stabilniejsze agenty, mniej baterii",
        summary: "Agenty w chmurze wracają do działania zamiast się zawieszać, Stella odpoczywa, gdy nic się nie zmienia, a nowe widoki i gry są sprawdzane staranniej.",
        highlights: [
          { title: "Agenty w chmurze, które wracają do działania", text: "Gdy przestrzeń robocza agenta w chmurze przestaje odpowiadać, agent wraca teraz do działania zamiast się zawieszać. Pełny dysk nie blokuje już sprzątania, fałszywych powiadomień o błędzie jest mniej, a zajęty agent nie wstrzymuje już wiadomości od innych." },
          { title: "Mniej zużycia baterii", text: "Wskaźniki stanu i lista zadań odpoczywają, gdy nic się nie zmienia, więc Stella zużywa mniej energii i grafiki, kiedy zadania działają w tle." },
          { title: "Staranniej sprawdzane widoki i gry", text: "Stella sprawdza nowe widoki i gry dokładniej. Układy wychodzące poza krawędź i gry, które niczego nie rysują, są wychwytywane i poprawiane przed zapisaniem, a jeśli coś nadal jest nie tak, Stella o tym powie." },
        ],
        more: [
          "Naprawiono awarię, która mogła wystąpić po powrocie do Stelli, gdy przez kilka minut była otwarta z grą lub podglądem 3D na czacie.",
          "Po otwarciu czatu po dłuższej przerwie nie widać już luki ani prawie pustego czatu, gdy wczytują się starsze wiadomości; to, co było widać, zostaje na miejscu.",
          "Tekst i pisanie są płynniejsze, a przewijanie pozostaje stabilne, gdy treść się zwija, rozwija lub zmienia rozmiar.",
          "Klawisz Tab poprawnie przechodzi między elementami sterującymi.",
          "Zawinięte wiersze tabel i zaokrąglone rogi są rysowane poprawnie.",
          "Ulepszona obsługa okien na Macu i Linuksie.",
        ],
      },
      sv: {
        title: "Stabilare agenter, snällare mot batteriet",
        summary: "Molnagenter återhämtar sig i stället för att fastna, Stella vilar när inget ändras, och nya vyer och spel kontrolleras noggrannare.",
        highlights: [
          { title: "Molnagenter som återhämtar sig", text: "När en molnagents arbetsyta slutar svara återhämtar sig agenten nu i stället för att fastna. En full disk hindrar inte längre städningen, falska felmeddelanden är ovanligare, och en upptagen agent håller inte längre upp meddelanden från andra." },
          { title: "Snällare mot batteriet", text: "Statusindikatorer och uppgiftslistan vilar när inget ändras, så Stella använder mindre ström och grafik medan uppgifter körs i bakgrunden." },
          { title: "Noggrannare kontrollerade vyer och spel", text: "Stella kontrollerar nya vyer och spel striktare. Layouter som hamnar utanför kanten och spel som inte ritar något upptäcks och rättas innan de sparas, och om något ändå inte blir rätt säger Stella det." },
        ],
        more: [
          "Åtgärdade en krasch som kunde inträffa när du kom tillbaka till Stella efter att ha lämnat appen öppen några minuter med ett spel eller en 3D-förhandsvisning i chatten.",
          "När du öppnar en chatt efter en stund borta visas inte längre ett glapp eller en nästan tom chatt medan äldre meddelanden laddas; det du såg ligger kvar.",
          "Text och skrivande känns mjukare, och scrollningen håller sig stadig när innehåll fälls ut, fälls ihop eller ändrar storlek.",
          "Tabb flyttar mellan kontroller som den ska.",
          "Tabellrader med radbrytning och rundade hörn ritas korrekt.",
          "Förbättrad fönsterhantering på Mac och Linux.",
        ],
      },
      nb: {
        title: "Stødigere agenter, snillere mot batteriet",
        summary: "Skyagenter kommer seg igjen i stedet for å bli sittende fast, Stella hviler når ingenting endrer seg, og nye visninger og spill sjekkes grundigere.",
        highlights: [
          { title: "Skyagenter som kommer seg igjen", text: "Når arbeidsområdet til en skyagent slutter å svare, kommer agenten seg nå igjen i stedet for å bli sittende fast. En full disk stopper ikke lenger oppryddingen, falske feilvarsler er sjeldnere, og en opptatt agent holder ikke lenger igjen meldinger fra andre." },
          { title: "Snillere mot batteriet", text: "Statusindikatorer og oppgavelisten hviler når ingenting endrer seg, så Stella bruker mindre strøm og grafikk mens oppgaver kjører i bakgrunnen." },
          { title: "Grundigere sjekkede visninger og spill", text: "Stella sjekker nye visninger og spill strengere. Oppsett som går ut over kanten og spill som ikke tegner noe, oppdages og rettes før de lagres, og hvis noe fortsatt ikke er riktig, sier Stella fra." },
        ],
        more: [
          "Rettet et krasj som kunne skje når du kom tilbake til Stella etter å ha latt appen stå åpen noen minutter med et spill eller en 3D-forhåndsvisning i chatten.",
          "Når du åpner en chat etter en stund borte, vises ikke lenger et hull eller en nesten tom chat mens eldre meldinger lastes; det du så, blir stående.",
          "Tekst og skriving føles jevnere, og rullingen holder seg stødig når innhold folder seg ut, folder seg sammen eller endrer størrelse.",
          "Tab flytter mellom kontroller slik den skal.",
          "Tabellrader med linjeskift og avrundede hjørner tegnes riktig.",
          "Forbedret vindushåndtering på Mac og Linux.",
        ],
      },
      da: {
        title: "Stabilere agenter, skånsommere mod batteriet",
        summary: "Cloud-agenter kommer sig i stedet for at sidde fast, Stella hviler, når intet ændrer sig, og nye visninger og spil tjekkes grundigere.",
        highlights: [
          { title: "Cloud-agenter, der kommer sig", text: "Når en cloud-agents arbejdsområde holder op med at svare, kommer agenten sig nu i stedet for at sidde fast. En fuld disk blokerer ikke længere oprydningen, falske fejlbeskeder er sjældnere, og en travl agent holder ikke længere beskeder fra andre tilbage." },
          { title: "Skånsommere mod batteriet", text: "Statusindikatorer og opgavelisten hviler, når intet ændrer sig, så Stella bruger mindre strøm og grafik, mens opgaver kører i baggrunden." },
          { title: "Grundigere tjekkede visninger og spil", text: "Stella tjekker nye visninger og spil strengere. Layouts, der løber ud over kanten, og spil, der ikke tegner noget, opdages og rettes, før de gemmes, og hvis noget stadig ikke er rigtigt, siger Stella det." },
        ],
        more: [
          "Rettede et nedbrud, der kunne ske, når du vendte tilbage til Stella efter at have ladet appen stå åben i et par minutter med et spil eller en 3D-forhåndsvisning i chatten.",
          "Når du åbner en chat efter at have været væk, vises der ikke længere et hul eller en næsten tom chat, mens ældre beskeder indlæses; det, du kunne se, bliver stående.",
          "Tekst og skrivning føles mere glidende, og rulningen forbliver rolig, når indhold foldes ud, foldes sammen eller skifter størrelse.",
          "Tab flytter mellem kontroller, som den skal.",
          "Tabelrækker med linjeskift og afrundede hjørner tegnes korrekt.",
          "Forbedret vindueshåndtering på Mac og Linux.",
        ],
      },
      fi: {
        title: "Vakaammat agentit, säästeliäämpi akulle",
        summary: "Pilviagentit toipuvat sen sijaan että jumittuisivat, Stella lepää, kun mikään ei muutu, ja uudet näkymät ja pelit tarkistetaan huolellisemmin.",
        highlights: [
          { title: "Pilviagentit, jotka toipuvat", text: "Kun pilviagentin työtila lakkaa vastaamasta, agentti toipuu nyt sen sijaan että jumittuisi. Täysi levy ei enää estä siivousta, virheellisiä epäonnistumisilmoituksia tulee harvemmin, eikä kiireinen agentti enää pidättele muiden viestejä." },
          { title: "Säästeliäämpi akulle", text: "Tilailmaisimet ja tehtävälista lepäävät, kun mikään ei muutu, joten Stella käyttää vähemmän virtaa ja grafiikkaa tehtävien pyöriessä taustalla." },
          { title: "Huolellisemmin tarkistetut näkymät ja pelit", text: "Stella tarkistaa uudet näkymät ja pelit tiukemmin. Reunan yli valuvat asettelut ja pelit, jotka eivät piirrä mitään, havaitaan ja korjataan ennen tallennusta, ja jos jokin ei silti ole kunnossa, Stella kertoo siitä." },
        ],
        more: [
          "Korjattu kaatuminen, joka saattoi tapahtua, kun palasit Stellaan jätettyäsi sen muutamaksi minuutiksi auki ja keskustelussa oli peli tai 3D-esikatselu.",
          "Kun avaat keskustelun oltuasi poissa, siinä ei enää näy aukkoa tai melkein tyhjää keskustelua vanhempien viestien latautuessa; se, mitä näit, pysyy paikallaan.",
          "Teksti ja kirjoittaminen tuntuvat sujuvammilta, ja vieritys pysyy vakaana, kun sisältö avautuu, sulkeutuu tai muuttaa kokoaan.",
          "Sarkain siirtyy säätimestä toiseen oikein.",
          "Rivitetyt taulukon rivit ja pyöristetyt kulmat piirretään oikein.",
          "Parannettu ikkunoiden käsittely Macilla ja Linuxilla.",
        ],
      },
      cs: {
        title: "Stabilnější agenti, šetrnější k baterii",
        summary: "Cloudoví agenti se zotaví, místo aby se zasekli, Stella odpočívá, když se nic nemění, a nová zobrazení a hry se kontrolují pečlivěji.",
        highlights: [
          { title: "Cloudoví agenti, kteří se zotaví", text: "Když pracovní prostor cloudového agenta přestane odpovídat, agent se teď zotaví, místo aby se zasekl. Plný disk už nebrání úklidu, falešných hlášení o selhání je méně a zaneprázdněný agent už nezdržuje zprávy od ostatních." },
          { title: "Šetrnější k baterii", text: "Ukazatele stavu a seznam úkolů odpočívají, když se nic nemění, takže Stella spotřebuje méně energie a grafického výkonu, zatímco úkoly běží na pozadí." },
          { title: "Pečlivěji kontrolovaná zobrazení a hry", text: "Stella kontroluje nová zobrazení a hry přísněji. Rozvržení, která přetékají přes okraj, a hry, které nic nevykreslí, se před uložením odhalí a opraví, a pokud něco stále není v pořádku, Stella vám to řekne." },
        ],
        more: [
          "Opravili jsme pád, ke kterému mohlo dojít, když jste se vrátili ke Stelle poté, co zůstala pár minut otevřená s hrou nebo 3D náhledem v chatu.",
          "Když otevřete chat po delší době, už se při načítání starších zpráv neobjeví mezera ani skoro prázdný chat; co jste viděli, zůstane na místě.",
          "Text a psaní jsou plynulejší a posouvání zůstává klidné, když se obsah rozbalí, sbalí nebo změní velikost.",
          "Klávesa Tab správně přechází mezi ovládacími prvky.",
          "Zalomené řádky tabulek a zaoblené rohy se vykreslují správně.",
          "Vylepšená práce s okny na Macu a Linuxu.",
        ],
      },
      el: {
        title: "Πιο σταθεροί πράκτορες, λιγότερη μπαταρία",
        summary: "Οι πράκτορες στο cloud ανακάμπτουν αντί να κολλάνε, η Stella ησυχάζει όταν δεν αλλάζει τίποτα, και οι νέες προβολές και τα παιχνίδια ελέγχονται πιο προσεκτικά.",
        highlights: [
          { title: "Πράκτορες στο cloud που ανακάμπτουν", text: "Όταν ο χώρος εργασίας ενός πράκτορα στο cloud σταματά να αποκρίνεται, ο πράκτορας πλέον ανακάμπτει αντί να κολλάει. Ένας γεμάτος δίσκος δεν εμποδίζει πια τον καθαρισμό, οι ψευδείς ειδοποιήσεις αποτυχίας είναι πιο σπάνιες, και ένας απασχολημένος πράκτορας δεν καθυστερεί πια τα μηνύματα από άλλους." },
          { title: "Λιγότερη μπαταρία", text: "Οι ενδείξεις κατάστασης και η λίστα εργασιών ησυχάζουν όταν δεν αλλάζει τίποτα, έτσι η Stella χρησιμοποιεί λιγότερη ενέργεια και γραφικά όσο οι εργασίες τρέχουν στο παρασκήνιο." },
          { title: "Προβολές και παιχνίδια με καλύτερο έλεγχο", text: "Η Stella ελέγχει πιο αυστηρά τις νέες προβολές και τα παιχνίδια. Διατάξεις που ξεφεύγουν από την άκρη και παιχνίδια που δεν σχεδιάζουν τίποτα εντοπίζονται και διορθώνονται πριν την αποθήκευση, και αν κάτι εξακολουθεί να μην είναι σωστό, η Stella σου το λέει." },
        ],
        more: [
          "Διορθώθηκε ένα σφάλμα που μπορούσε να κλείσει απότομα τη Stella όταν επέστρεφες αφού την είχες αφήσει ανοιχτή για λίγα λεπτά με ένα παιχνίδι ή μια προεπισκόπηση 3D στη συνομιλία.",
          "Όταν ανοίγεις μια συνομιλία μετά από καιρό, δεν εμφανίζεται πια κενό ή σχεδόν άδεια συνομιλία όσο φορτώνουν τα παλαιότερα μηνύματα· ό,τι έβλεπες μένει στη θέση του.",
          "Το κείμενο και η πληκτρολόγηση είναι πιο ομαλά, και η κύλιση μένει σταθερή όταν το περιεχόμενο ανοίγει, κλείνει ή αλλάζει μέγεθος.",
          "Το Tab μετακινείται σωστά από στοιχείο σε στοιχείο.",
          "Οι γραμμές πινάκων με αναδίπλωση και οι στρογγυλεμένες γωνίες σχεδιάζονται σωστά.",
          "Βελτιώσεις στη διαχείριση παραθύρων σε Mac και Linux.",
        ],
      },
      tr: {
        title: "Daha sağlam ajanlar, daha az pil",
        summary: "Bulut ajanları takılıp kalmak yerine toparlanıyor, Stella hiçbir şey değişmediğinde dinleniyor, yeni görünümler ve oyunlar da daha dikkatli kontrol ediliyor.",
        highlights: [
          { title: "Toparlanan bulut ajanları", text: "Bir bulut ajanının çalışma alanı yanıt vermeyi bıraktığında, ajan artık takılıp kalmak yerine toparlanıyor. Dolu bir disk artık temizliği engellemiyor, yanlış hata bildirimleri azaldı ve meşgul bir ajan artık başkalarından gelen mesajları bekletmiyor." },
          { title: "Pil dostu", text: "Durum göstergeleri ve görev listesi hiçbir şey değişmediğinde dinleniyor; böylece görevler arka planda çalışırken Stella daha az güç ve grafik kullanıyor." },
          { title: "Daha iyi kontrol edilen görünümler ve oyunlar", text: "Stella yeni görünümleri ve oyunları daha sıkı kontrol ediyor. Kenardan taşan düzenler ve hiçbir şey çizmeyen oyunlar kaydetmeden önce yakalanıp düzeltiliyor; biri hâlâ doğru değilse Stella bunu size söylüyor." },
        ],
        more: [
          "Sohbette bir oyun veya 3D önizleme varken Stella'yı birkaç dakika açık bırakıp geri döndüğünüzde yaşanabilen bir çökme düzeltildi.",
          "Bir süre uzak kaldıktan sonra bir sohbeti açtığınızda, eski mesajlar yüklenirken artık boşluk ya da neredeyse boş bir sohbet görünmüyor; gördüğünüz şey yerinde kalıyor.",
          "Metin ve yazma daha akıcı, içerik açılıp kapandığında veya boyutu değiştiğinde kaydırma sabit kalıyor.",
          "Tab tuşu kontroller arasında düzgün geçiş yapıyor.",
          "Satırı kaydırılan tablo satırları ve yuvarlatılmış köşeler doğru çiziliyor.",
          "Mac ve Linux'ta pencere yönetiminde iyileştirmeler.",
        ],
      },
      ro: {
        title: "Agenți mai stabili, mai puțină baterie",
        summary: "Agenții din cloud își revin în loc să se blocheze, Stella se odihnește când nu se schimbă nimic, iar noile vizualizări și jocuri sunt verificate mai atent.",
        highlights: [
          { title: "Agenți din cloud care își revin", text: "Când spațiul de lucru al unui agent din cloud nu mai răspunde, agentul își revine acum în loc să se blocheze. Un disc plin nu mai împiedică curățenia, notificările false de eșec sunt mai rare, iar un agent ocupat nu mai ține pe loc mesajele de la alții." },
          { title: "Mai puțină baterie", text: "Indicatorii de stare și lista de sarcini se odihnesc când nu se schimbă nimic, așa că Stella folosește mai puțină energie și grafică în timp ce sarcinile rulează în fundal." },
          { title: "Vizualizări și jocuri verificate mai bine", text: "Stella verifică mai strict noile vizualizări și jocuri. Aspectele care ies peste margine și jocurile care nu desenează nimic sunt depistate și reparate înainte de salvare, iar dacă ceva tot nu e în regulă, Stella îți spune." },
        ],
        more: [
          "Am remediat o blocare care putea închide Stella când reveneai după ce o lăsai deschisă câteva minute cu un joc sau o previzualizare 3D în conversație.",
          "Când deschizi o conversație după o vreme, nu mai apare un gol sau o conversație aproape goală cât se încarcă mesajele mai vechi; ce vedeai rămâne la locul lui.",
          "Textul și tastarea sunt mai fluide, iar derularea rămâne stabilă când conținutul se pliază, se desfășoară sau își schimbă dimensiunea.",
          "Tasta Tab trece corect de la un control la altul.",
          "Rândurile de tabel cu text pe mai multe linii și colțurile rotunjite sunt desenate corect.",
          "Îmbunătățiri ale gestionării ferestrelor pe Mac și Linux.",
        ],
      },
      hu: {
        title: "Stabilabb ügynökök, kíméletesebb akkuhasználat",
        summary: "A felhőügynökök elakadás helyett helyreállnak, a Stella pihen, amikor semmi sem változik, és az új nézeteket és játékokat alaposabban ellenőrzi.",
        highlights: [
          { title: "Helyreálló felhőügynökök", text: "Ha egy felhőügynök munkaterülete nem válaszol, az ügynök mostantól helyreáll ahelyett, hogy elakadna. A megtelt lemez már nem akadályozza a takarítást, ritkábbak a téves hibaértesítések, és egy elfoglalt ügynök már nem tartja fel mások üzeneteit." },
          { title: "Kíméletesebb akkuhasználat", text: "Az állapotjelzők és a feladatlista pihennek, amikor semmi sem változik, így a Stella kevesebb energiát és grafikus erőforrást használ, amíg a feladatok a háttérben futnak." },
          { title: "Alaposabban ellenőrzött nézetek és játékok", text: "A Stella szigorúbban ellenőrzi az új nézeteket és játékokat. Az oldalt kilógó elrendezéseket és a semmit sem rajzoló játékokat mentés előtt kiszűri és kijavítja, és ha valami még mindig nem jó, a Stella szól." },
        ],
        more: [
          "Kijavítottunk egy összeomlást, amely akkor fordulhatott elő, amikor visszatértél a Stellához, miután néhány percre nyitva hagytad egy játékkal vagy 3D-előnézettel a csevegésben.",
          "Ha egy idő után megnyitsz egy csevegést, a régebbi üzenetek betöltése közben már nem jelenik meg üres rés vagy szinte üres csevegés; ami látszott, az a helyén marad.",
          "A szöveg és a gépelés gördülékenyebb, a görgetés pedig nyugodt marad, amikor a tartalom kinyílik, összecsukódik vagy átméreteződik.",
          "A Tab billentyű rendesen lép a vezérlők között.",
          "A tördelt táblázatsorok és a lekerekített sarkok helyesen jelennek meg.",
          "Javított ablakkezelés Macen és Linuxon.",
        ],
      },
      ar: {
        title: "وكلاء أكثر ثباتًا واستهلاك أقل للبطارية",
        summary: "وكلاء السحابة يتعافون بدل أن يعلقوا، وStella تهدأ عندما لا يتغير شيء، وطرق العرض والألعاب الجديدة تُفحص بعناية أكبر.",
        highlights: [
          { title: "وكلاء سحابة يتعافون", text: "عندما تتوقف مساحة عمل أحد وكلاء السحابة عن الاستجابة، يتعافى الوكيل الآن بدل أن يعلق. القرص الممتلئ لم يعد يمنع التنظيف، وتنبيهات الفشل الخاطئة صارت أقل، والوكيل المشغول لم يعد يؤخر الرسائل القادمة من غيره." },
          { title: "استهلاك أقل للبطارية", text: "مؤشرات الحالة وقائمة المهام تهدأ عندما لا يتغير شيء، لذلك تستهلك Stella طاقة ورسومات أقل أثناء تشغيل المهام في الخلفية." },
          { title: "طرق عرض وألعاب مفحوصة بشكل أفضل", text: "تفحص Stella طرق العرض والألعاب الجديدة بصرامة أكبر. التخطيطات التي تخرج عن الحافة والألعاب التي لا ترسم شيئًا تُكتشف وتُصلح قبل الحفظ، وإذا بقي شيء غير صحيح تخبرك Stella بذلك." },
        ],
        more: [
          "إصلاح عطل كان قد يغلق Stella فجأة عند عودتك إليها بعد تركها مفتوحة لبضع دقائق مع لعبة أو معاينة ثلاثية الأبعاد في المحادثة.",
          "عند فتح محادثة بعد غياب، لم تعد تظهر فجوة أو محادثة شبه فارغة أثناء تحميل الرسائل الأقدم؛ ما كان ظاهرًا يبقى في مكانه.",
          "النص والكتابة أكثر سلاسة، والتمرير يبقى ثابتًا عندما ينطوي المحتوى أو ينفتح أو يتغير حجمه.",
          "مفتاح Tab ينتقل بين عناصر التحكم كما ينبغي.",
          "صفوف الجداول الملتفة والزوايا المستديرة تُرسم بشكل صحيح.",
          "تحسينات في التعامل مع النوافذ على Mac وLinux.",
        ],
      },
      hi: {
        title: "ज़्यादा भरोसेमंद एजेंट, बैटरी पर हल्की",
        summary: "क्लाउड एजेंट अटकने के बजाय संभल जाते हैं, कुछ न बदलने पर Stella आराम करती है, और नए व्यू और गेम ज़्यादा ध्यान से जाँचे जाते हैं।",
        highlights: [
          { title: "संभल जाने वाले क्लाउड एजेंट", text: "जब किसी क्लाउड एजेंट का वर्कस्पेस जवाब देना बंद कर देता है, तो एजेंट अब अटकने के बजाय संभल जाता है। भरी हुई डिस्क अब सफ़ाई नहीं रोकती, गलत विफलता सूचनाएँ कम आती हैं, और व्यस्त एजेंट अब दूसरों के मैसेज नहीं रोकता।" },
          { title: "बैटरी पर हल्की", text: "कुछ न बदलने पर स्टेटस इंडिकेटर और टास्क लिस्ट आराम करते हैं, इसलिए बैकग्राउंड में काम चलते समय Stella कम बिजली और ग्राफ़िक्स इस्तेमाल करती है।" },
          { title: "बेहतर जाँचे गए व्यू और गेम", text: "Stella नए व्यू और गेम को ज़्यादा सख्ती से जाँचती है। किनारे से बाहर निकलने वाले लेआउट और कुछ भी न दिखाने वाले गेम सेव करने से पहले पकड़कर ठीक कर दिए जाते हैं, और अगर फिर भी कुछ ठीक न हो तो Stella आपको बताती है।" },
        ],
        more: [
          "चैट में गेम या 3D प्रीव्यू के साथ Stella को कुछ मिनट खुला छोड़कर लौटने पर होने वाला क्रैश ठीक किया गया।",
          "कुछ देर दूर रहने के बाद चैट खोलने पर, पुराने मैसेज लोड होते समय अब खाली जगह या लगभग खाली चैट नहीं दिखती; जो दिख रहा था वह अपनी जगह बना रहता है।",
          "टेक्स्ट और टाइपिंग ज़्यादा स्मूथ हैं, और कंटेंट के खुलने, बंद होने या आकार बदलने पर स्क्रॉलिंग स्थिर रहती है।",
          "Tab कंट्रोल के बीच ठीक से आगे बढ़ता है।",
          "कई लाइनों वाली टेबल की पंक्तियाँ और गोल कोने सही बनते हैं।",
          "Mac और Linux पर विंडो संभालने में सुधार।",
        ],
      },
      id: {
        title: "Agen lebih stabil, lebih hemat baterai",
        summary: "Agen cloud pulih sendiri alih-alih macet, Stella beristirahat saat tidak ada yang berubah, dan tampilan serta game baru diperiksa lebih teliti.",
        highlights: [
          { title: "Agen cloud yang bisa pulih", text: "Saat ruang kerja agen cloud berhenti merespons, agen kini pulih alih-alih macet. Disk penuh tidak lagi menghalangi pembersihan, pemberitahuan gagal yang keliru makin jarang, dan agen yang sibuk tidak lagi menahan pesan dari yang lain." },
          { title: "Lebih hemat baterai", text: "Indikator status dan daftar tugas beristirahat saat tidak ada yang berubah, jadi Stella memakai lebih sedikit daya dan grafis selama tugas berjalan di latar belakang." },
          { title: "Tampilan dan game yang diperiksa lebih baik", text: "Stella memeriksa tampilan dan game baru dengan lebih ketat. Tata letak yang keluar dari sisi layar dan game yang tidak menggambar apa pun ketahuan dan diperbaiki sebelum disimpan, dan kalau masih ada yang belum benar, Stella memberi tahu kamu." },
        ],
        more: [
          "Memperbaiki crash yang bisa terjadi saat Anda kembali ke Stella setelah membiarkannya terbuka beberapa menit dengan game atau pratinjau 3D di chat.",
          "Membuka chat setelah lama ditinggal tidak lagi menampilkan celah atau chat yang hampir kosong selama pesan lama dimuat; yang tadi terlihat tetap di tempatnya.",
          "Teks dan pengetikan terasa lebih mulus, dan guliran tetap stabil saat konten terlipat, terbuka, atau berubah ukuran.",
          "Tombol Tab berpindah antarkontrol dengan benar.",
          "Baris tabel yang terbungkus dan sudut membulat digambar dengan benar.",
          "Peningkatan penanganan jendela di Mac dan Linux.",
        ],
      },
      vi: {
        title: "Tác tử ổn định hơn, tiết kiệm pin hơn",
        summary: "Tác tử đám mây tự phục hồi thay vì bị kẹt, Stella nghỉ khi không có gì thay đổi, và chế độ xem cùng trò chơi mới được kiểm tra kỹ hơn.",
        highlights: [
          { title: "Tác tử đám mây tự phục hồi", text: "Khi không gian làm việc của một tác tử đám mây ngừng phản hồi, tác tử giờ sẽ tự phục hồi thay vì bị kẹt. Ổ đĩa đầy không còn chặn việc dọn dẹp, thông báo lỗi sai ít hơn, và một tác tử đang bận không còn giữ lại tin nhắn từ các tác tử khác." },
          { title: "Tiết kiệm pin hơn", text: "Các chỉ báo trạng thái và danh sách tác vụ nghỉ khi không có gì thay đổi, nên Stella dùng ít điện và đồ họa hơn trong lúc các tác vụ chạy nền." },
          { title: "Chế độ xem và trò chơi được kiểm tra kỹ hơn", text: "Stella kiểm tra chế độ xem và trò chơi mới chặt chẽ hơn. Bố cục tràn ra ngoài cạnh và trò chơi không vẽ gì được phát hiện và sửa trước khi lưu, và nếu vẫn còn chỗ chưa đúng, Stella sẽ báo cho bạn." },
        ],
        more: [
          "Đã sửa lỗi khiến Stella có thể bị thoát đột ngột khi bạn quay lại sau khi để ứng dụng mở vài phút với một trò chơi hoặc bản xem trước 3D trong cuộc trò chuyện.",
          "Mở lại một cuộc trò chuyện sau một thời gian vắng mặt không còn hiện khoảng trống hay cuộc trò chuyện gần như trống trong lúc tải tin nhắn cũ; những gì bạn đang thấy vẫn giữ nguyên.",
          "Chữ và thao tác gõ mượt hơn, và thao tác cuộn vẫn ổn định khi nội dung thu gọn, mở ra hoặc đổi kích thước.",
          "Phím Tab chuyển giữa các điều khiển đúng cách.",
          "Hàng bảng xuống dòng và góc bo tròn được vẽ chính xác.",
          "Cải thiện cách xử lý cửa sổ trên Mac và Linux.",
        ],
      },
      th: {
        title: "เอเจนต์เสถียรขึ้น ประหยัดแบตเตอรี่ขึ้น",
        summary: "เอเจนต์บนคลาวด์ฟื้นตัวได้เองแทนที่จะค้าง Stella พักเมื่อไม่มีอะไรเปลี่ยน และมุมมองกับเกมใหม่ได้รับการตรวจอย่างละเอียดขึ้น",
        highlights: [
          { title: "เอเจนต์บนคลาวด์ที่ฟื้นตัวได้", text: "เมื่อพื้นที่ทำงานของเอเจนต์บนคลาวด์หยุดตอบสนอง ตอนนี้เอเจนต์จะฟื้นตัวแทนที่จะค้าง ดิสก์เต็มไม่ขวางการล้างข้อมูลอีกต่อไป การแจ้งเตือนว่าล้มเหลวที่ไม่จริงน้อยลง และเอเจนต์ที่ยุ่งอยู่จะไม่กักข้อความจากผู้อื่นอีกต่อไป" },
          { title: "ประหยัดแบตเตอรี่ขึ้น", text: "ตัวบอกสถานะและรายการงานจะพักเมื่อไม่มีอะไรเปลี่ยน Stella จึงใช้พลังงานและกราฟิกน้อยลงขณะที่งานรันอยู่เบื้องหลัง" },
          { title: "มุมมองและเกมที่ตรวจละเอียดขึ้น", text: "Stella ตรวจมุมมองและเกมใหม่อย่างเข้มงวดขึ้น เลย์เอาต์ที่ล้นออกด้านข้างและเกมที่ไม่วาดอะไรเลยจะถูกพบและแก้ก่อนบันทึก และถ้ายังไม่ถูกต้อง Stella จะบอกคุณ" },
        ],
        more: [
          "แก้ปัญหาแอปหยุดทำงานที่อาจเกิดขึ้นเมื่อกลับมาที่ Stella หลังจากเปิดทิ้งไว้ไม่กี่นาทีโดยมีเกมหรือตัวอย่าง 3D อยู่ในแชต",
          "เปิดแชตหลังจากห่างไปสักพัก จะไม่เห็นช่องว่างหรือแชตที่แทบว่างเปล่าขณะโหลดข้อความเก่าอีกต่อไป สิ่งที่เห็นอยู่จะคงอยู่ที่เดิม",
          "ข้อความและการพิมพ์ลื่นขึ้น และการเลื่อนยังนิ่งเมื่อเนื้อหาพับ กาง หรือเปลี่ยนขนาด",
          "ปุ่ม Tab เลื่อนระหว่างตัวควบคุมได้อย่างถูกต้อง",
          "แถวตารางที่ขึ้นบรรทัดใหม่และมุมโค้งมนแสดงผลได้ถูกต้อง",
          "ปรับปรุงการจัดการหน้าต่างบน Mac และ Linux",
        ],
      },
      he: {
        title: "סוכנים יציבים יותר, חסכוניים יותר בסוללה",
        summary: "סוכני ענן מתאוששים במקום להיתקע, Stella נחה כשדבר לא משתנה, ותצוגות ומשחקים חדשים נבדקים בקפידה רבה יותר.",
        highlights: [
          { title: "סוכני ענן שמתאוששים", text: "כשסביבת העבודה של סוכן ענן מפסיקה להגיב, הסוכן מתאושש עכשיו במקום להיתקע. דיסק מלא כבר לא חוסם את הניקוי, התראות שווא על כישלון נדירות יותר, וסוכן עסוק כבר לא מעכב הודעות מאחרים." },
          { title: "חסכונית יותר בסוללה", text: "מחווני הסטטוס ורשימת המשימות נחים כשדבר לא משתנה, כך ש-Stella צורכת פחות חשמל וגרפיקה בזמן שמשימות רצות ברקע." },
          { title: "תצוגות ומשחקים שנבדקים טוב יותר", text: "Stella בודקת תצוגות ומשחקים חדשים בקפדנות רבה יותר. פריסות שגולשות מעבר לצד ומשחקים שלא מציירים כלום מזוהים ומתוקנים לפני השמירה, ואם משהו עדיין לא תקין, Stella אומרת לך." },
        ],
        more: [
          "תוקנה קריסה שהייתה עלולה לקרות כשחזרת ל-Stella אחרי שהשארת אותה פתוחה לכמה דקות עם משחק או תצוגה מקדימה בתלת-ממד בשיחה.",
          "פתיחת שיחה אחרי היעדרות כבר לא מציגה רווח ריק או שיחה כמעט ריקה בזמן שהודעות ישנות נטענות; מה שראית נשאר במקומו.",
          "הטקסט וההקלדה חלקים יותר, והגלילה נשארת יציבה כשתוכן נפתח, נסגר או משנה גודל.",
          "מקש Tab עובר בין פקדים כמו שצריך.",
          "שורות טבלה עם גלישת טקסט ופינות מעוגלות מצוירות כראוי.",
          "שיפורים בטיפול בחלונות ב-Mac וב-Linux.",
        ],
      },
    },
  },
  {
    date: "2026-12-14",
    release: 110,
    at: "2026-12-15T01:00:27.460Z",
    title: "Views that feel built in",
    summary: "New Views and Apps use Stella's own controls, games run straight on your graphics card, and getting started is easier.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Views that feel built in", text: "New Views and Apps are now made from Stella's own controls, so they open instantly, scroll smoothly and look at home on your computer. Stella checks each one before saving it and fixes what looks wrong. Views and Apps you already have keep working as they are." },
      { title: "Games at full speed", text: "Games Stella makes now run directly on your graphics card, take keyboard and controller input, and save your progress reliably." },
      { title: "An easier start", text: "Your first question stays in view on small screens, you can choose a first task right on the download page, and if your first request ends without an answer you can try again in one click." },
    ],
    more: [
      "Charts, tables and buttons inside Stella's answers use the same controls as Views.",
      "Long lists scroll faster, because Stella only draws what's on screen.",
      "Web pages and HTML Views scroll smoothly, and buttons that stay on screen keep working while you scroll.",
      "Dictated messages stay visible while they're being sent.",
      "Updates switch in more smoothly, and on Windows your own changes are picked up sooner.",
    ],
    translations: {
      es: {
        title: "Vistas que se sienten parte de Stella",
        summary: "Las nuevas vistas y apps usan los controles propios de Stella, los juegos funcionan directamente en tu tarjeta gráfica y empezar es más fácil.",
        highlights: [
          { title: "Vistas que se sienten parte de Stella", text: "Las nuevas vistas y apps ahora se hacen con los controles propios de Stella, así que se abren al instante, se desplazan con fluidez y se ven como en casa en tu ordenador. Stella revisa cada una antes de guardarla y arregla lo que no se ve bien. Las vistas y apps que ya tienes siguen funcionando como siempre." },
          { title: "Juegos a toda velocidad", text: "Los juegos que hace Stella ahora funcionan directamente en tu tarjeta gráfica, responden al teclado y al mando, y guardan tu progreso sin fallos." },
          { title: "Un comienzo más fácil", text: "Tu primera pregunta se mantiene a la vista en pantallas pequeñas, puedes elegir una primera tarea directamente en la página de descarga y, si tu primera petición termina sin respuesta, puedes volver a intentarlo con un clic." },
        ],
        more: [
          "Los gráficos, tablas y botones dentro de las respuestas de Stella usan los mismos controles que las vistas.",
          "Las listas largas se desplazan más rápido, porque Stella solo dibuja lo que está en pantalla.",
          "Las páginas web y las vistas HTML se desplazan con fluidez, y los botones que se quedan fijos en pantalla siguen funcionando mientras te desplazas.",
          "Los mensajes dictados siguen visibles mientras se envían.",
          "Las actualizaciones se aplican con más suavidad, y en Windows tus propios cambios se recogen antes.",
        ],
      },
      fr: {
        title: "Des vues qui font partie de Stella",
        summary: "Les nouvelles vues et apps utilisent les commandes de Stella, les jeux tournent directement sur votre carte graphique, et bien démarrer est plus simple.",
        highlights: [
          { title: "Des vues qui font partie de Stella", text: "Les nouvelles vues et apps sont désormais faites avec les commandes de Stella : elles s'ouvrent instantanément, défilent sans à-coups et ont l'air chez elles sur votre ordinateur. Stella vérifie chacune avant de l'enregistrer et corrige ce qui ne va pas. Les vues et apps que vous avez déjà continuent de fonctionner comme avant." },
          { title: "Des jeux à pleine vitesse", text: "Les jeux que crée Stella tournent désormais directement sur votre carte graphique, répondent au clavier et à la manette, et enregistrent votre progression de façon fiable." },
          { title: "Un démarrage plus simple", text: "Votre première question reste visible sur les petits écrans, vous pouvez choisir une première tâche directement sur la page de téléchargement, et si votre première demande se termine sans réponse, vous pouvez réessayer en un clic." },
        ],
        more: [
          "Les graphiques, tableaux et boutons dans les réponses de Stella utilisent les mêmes commandes que les vues.",
          "Les longues listes défilent plus vite, car Stella ne dessine que ce qui est à l'écran.",
          "Les pages web et les vues HTML défilent sans à-coups, et les boutons qui restent à l'écran fonctionnent toujours pendant le défilement.",
          "Les messages dictés restent visibles pendant leur envoi.",
          "Les mises à jour s'installent plus en douceur, et sous Windows vos propres modifications sont prises en compte plus tôt.",
        ],
      },
      de: {
        title: "Ansichten wie aus einem Guss",
        summary: "Neue Ansichten und Apps nutzen Stellas eigene Bedienelemente, Spiele laufen direkt auf deiner Grafikkarte, und der Einstieg ist leichter.",
        highlights: [
          { title: "Ansichten wie aus einem Guss", text: "Neue Ansichten und Apps bestehen jetzt aus Stellas eigenen Bedienelementen. Sie öffnen sofort, scrollen flüssig und fügen sich ganz natürlich in deinen Computer ein. Stella prüft jede vor dem Speichern und behebt, was nicht richtig aussieht. Ansichten und Apps, die du schon hast, funktionieren weiter wie bisher." },
          { title: "Spiele mit voller Geschwindigkeit", text: "Spiele, die Stella erstellt, laufen jetzt direkt auf deiner Grafikkarte, lassen sich mit Tastatur und Controller steuern und speichern deinen Fortschritt zuverlässig." },
          { title: "Ein leichterer Einstieg", text: "Deine erste Frage bleibt auf kleinen Bildschirmen sichtbar, du kannst direkt auf der Download-Seite eine erste Aufgabe auswählen, und wenn deine erste Anfrage ohne Antwort endet, kannst du es mit einem Klick erneut versuchen." },
        ],
        more: [
          "Diagramme, Tabellen und Schaltflächen in Stellas Antworten nutzen dieselben Bedienelemente wie Ansichten.",
          "Lange Listen scrollen schneller, weil Stella nur zeichnet, was auf dem Bildschirm zu sehen ist.",
          "Webseiten und HTML-Ansichten scrollen flüssig, und Schaltflächen, die am Bildschirm stehen bleiben, funktionieren beim Scrollen weiter.",
          "Diktierte Nachrichten bleiben sichtbar, während sie gesendet werden.",
          "Updates werden sanfter eingespielt, und unter Windows werden deine eigenen Änderungen früher übernommen.",
        ],
      },
      it: {
        title: "Viste che sembrano parte di Stella",
        summary: "Le nuove viste e app usano i controlli di Stella, i giochi girano direttamente sulla tua scheda grafica e iniziare è più facile.",
        highlights: [
          { title: "Viste che sembrano parte di Stella", text: "Le nuove viste e app ora sono fatte con i controlli di Stella, così si aprono subito, scorrono in modo fluido e sembrano di casa sul tuo computer. Stella controlla ognuna prima di salvarla e sistema ciò che non va. Le viste e le app che hai già continuano a funzionare come prima." },
          { title: "Giochi alla massima velocità", text: "I giochi creati da Stella ora girano direttamente sulla tua scheda grafica, rispondono a tastiera e controller e salvano i tuoi progressi in modo affidabile." },
          { title: "Un inizio più facile", text: "La tua prima domanda resta visibile sugli schermi piccoli, puoi scegliere un primo compito direttamente dalla pagina di download e, se la tua prima richiesta finisce senza risposta, puoi riprovare con un clic." },
        ],
        more: [
          "Grafici, tabelle e pulsanti nelle risposte di Stella usano gli stessi controlli delle viste.",
          "Le liste lunghe scorrono più velocemente, perché Stella disegna solo ciò che è sullo schermo.",
          "Le pagine web e le viste HTML scorrono in modo fluido, e i pulsanti che restano fissi sullo schermo continuano a funzionare mentre scorri.",
          "I messaggi dettati restano visibili mentre vengono inviati.",
          "Gli aggiornamenti si applicano in modo più fluido, e su Windows le tue modifiche vengono recepite prima.",
        ],
      },
      pt: {
        title: "Vistas que parecem parte da Stella",
        summary: "As novas vistas e apps usam os controles da própria Stella, os jogos rodam direto na sua placa de vídeo e começar ficou mais fácil.",
        highlights: [
          { title: "Vistas que parecem parte da Stella", text: "As novas vistas e apps agora são feitos com os controles da própria Stella, então abrem na hora, rolam suavemente e combinam com o seu computador. A Stella confere cada um antes de salvar e corrige o que parece errado. As vistas e apps que você já tem continuam funcionando como antes." },
          { title: "Jogos em velocidade máxima", text: "Os jogos que a Stella cria agora rodam direto na sua placa de vídeo, aceitam teclado e controle, e salvam seu progresso de forma confiável." },
          { title: "Um começo mais fácil", text: "Sua primeira pergunta fica visível em telas pequenas, você pode escolher uma primeira tarefa direto na página de download e, se seu primeiro pedido terminar sem resposta, pode tentar de novo com um clique." },
        ],
        more: [
          "Gráficos, tabelas e botões nas respostas da Stella usam os mesmos controles das vistas.",
          "Listas longas rolam mais rápido, porque a Stella desenha só o que está na tela.",
          "Páginas da web e vistas HTML rolam suavemente, e botões que ficam fixos na tela continuam funcionando enquanto você rola.",
          "Mensagens ditadas continuam visíveis enquanto são enviadas.",
          "As atualizações entram de forma mais suave, e no Windows suas próprias alterações são aplicadas mais cedo.",
        ],
      },
      nl: {
        title: "Weergaven die echt bij Stella horen",
        summary: "Nieuwe weergaven en apps gebruiken Stella's eigen bedieningselementen, games draaien direct op je videokaart, en beginnen is makkelijker.",
        highlights: [
          { title: "Weergaven die echt bij Stella horen", text: "Nieuwe weergaven en apps worden nu gemaakt met Stella's eigen bedieningselementen, dus ze openen meteen, scrollen soepel en voelen thuis op je computer. Stella controleert elke weergave voordat die wordt opgeslagen en lost op wat er niet goed uitziet. Weergaven en apps die je al hebt, blijven gewoon werken." },
          { title: "Games op volle snelheid", text: "Games die Stella maakt, draaien nu direct op je videokaart, werken met toetsenbord en controller, en slaan je voortgang betrouwbaar op." },
          { title: "Makkelijker beginnen", text: "Je eerste vraag blijft in beeld op kleine schermen, je kunt meteen op de downloadpagina een eerste taak kiezen, en als je eerste verzoek zonder antwoord eindigt, probeer je het met één klik opnieuw." },
        ],
        more: [
          "Grafieken, tabellen en knoppen in de antwoorden van Stella gebruiken dezelfde bedieningselementen als weergaven.",
          "Lange lijsten scrollen sneller, omdat Stella alleen tekent wat er op het scherm staat.",
          "Webpagina's en HTML-weergaven scrollen soepel, en knoppen die op hun plek blijven staan, blijven werken terwijl je scrollt.",
          "Ingesproken berichten blijven zichtbaar terwijl ze worden verstuurd.",
          "Updates worden soepeler doorgevoerd, en op Windows worden je eigen wijzigingen sneller opgepikt.",
        ],
      },
      ru: {
        title: "Представления как родные",
        summary: "Новые представления и приложения собраны из собственных элементов Stella, игры работают прямо на вашей видеокарте, а начать стало проще.",
        highlights: [
          { title: "Представления как родные", text: "Новые представления и приложения теперь собираются из собственных элементов управления Stella, поэтому открываются мгновенно, плавно прокручиваются и выглядят на вашем компьютере как родные. Stella проверяет каждое перед сохранением и исправляет то, что выглядит не так. Представления и приложения, которые у вас уже есть, работают как прежде." },
          { title: "Игры на полной скорости", text: "Игры, которые создаёт Stella, теперь работают прямо на вашей видеокарте, управляются с клавиатуры и геймпада и надёжно сохраняют прогресс." },
          { title: "Начать проще", text: "Ваш первый вопрос остаётся на виду на небольших экранах, первую задачу можно выбрать прямо на странице загрузки, а если первый запрос завершился без ответа, его можно повторить одним нажатием." },
        ],
        more: [
          "Графики, таблицы и кнопки в ответах Stella используют те же элементы управления, что и представления.",
          "Длинные списки прокручиваются быстрее: Stella рисует только то, что видно на экране.",
          "Веб-страницы и HTML-представления плавно прокручиваются, а закреплённые на экране кнопки работают и во время прокрутки.",
          "Надиктованные сообщения остаются на виду, пока отправляются.",
          "Обновления применяются плавнее, а в Windows ваши собственные изменения подхватываются быстрее.",
        ],
      },
      ja: {
        title: "Stella になじむビュー",
        summary: "新しいビューとアプリは Stella 自身のコントロールで作られ、ゲームはグラフィックカードで直接動き、使い始めるのも簡単になりました。",
        highlights: [
          { title: "Stella になじむビュー", text: "新しいビューとアプリは Stella 自身のコントロールで作られるようになり、すぐに開き、なめらかにスクロールし、パソコンに自然になじみます。Stella は保存する前にひとつずつ確認し、おかしな見た目を直します。すでにあるビューとアプリはこれまでどおり使えます。" },
          { title: "フルスピードのゲーム", text: "Stella が作るゲームはグラフィックカードで直接動くようになり、キーボードとコントローラーで操作でき、進行状況も確実に保存されます。" },
          { title: "もっと簡単に始められる", text: "小さな画面でも最初の質問が見えたままになり、ダウンロードページで最初のタスクを選べるようになりました。最初のリクエストが答えなしで終わっても、ワンクリックでやり直せます。" },
        ],
        more: [
          "Stella の回答内のグラフ、表、ボタンがビューと同じコントロールを使うようになりました。",
          "長いリストのスクロールが速くなりました。Stella は画面に映っている部分だけを描きます。",
          "Web ページと HTML ビューがなめらかにスクロールし、画面に固定されたボタンもスクロール中に使えます。",
          "音声入力したメッセージが、送信中も表示されたままになりました。",
          "アップデートの切り替えがよりスムーズになり、Windows では自分で加えた変更がより早く反映されます。",
        ],
      },
      "zh-Hans": {
        title: "像原生一样的视图",
        summary: "新的视图和应用使用 Stella 自己的控件，游戏直接在你的显卡上运行，上手也更容易了。",
        highlights: [
          { title: "像原生一样的视图", text: "新的视图和应用现在由 Stella 自己的控件构成，所以打开很快、滚动流畅，在你的电脑上看起来就像原生的一样。Stella 会在保存前逐一检查，并修好看起来不对的地方。你已有的视图和应用照常使用。" },
          { title: "全速运行的游戏", text: "Stella 做的游戏现在直接在你的显卡上运行，支持键盘和手柄，并能可靠地保存你的进度。" },
          { title: "上手更容易", text: "在小屏幕上，你的第一个问题会一直显示；你可以直接在下载页面选好第一个任务；如果第一个请求没有得到回答，点一下就能重试。" },
        ],
        more: [
          "Stella 回答里的图表、表格和按钮使用与视图相同的控件。",
          "长列表滚动更快了，因为 Stella 只绘制屏幕上显示的部分。",
          "网页和 HTML 视图滚动流畅，固定在屏幕上的按钮在滚动时也能正常使用。",
          "语音输入的消息在发送时会一直显示。",
          "更新切换得更顺畅，在 Windows 上你自己的改动也会更快生效。",
        ],
      },
      "zh-Hant": {
        title: "像原生一樣的檢視",
        summary: "新的檢視和 App 使用 Stella 自己的控制項，遊戲直接在你的顯示卡上執行，上手也更容易了。",
        highlights: [
          { title: "像原生一樣的檢視", text: "新的檢視和 App 現在由 Stella 自己的控制項構成，所以開啟很快、捲動流暢，在你的電腦上看起來就像原生的一樣。Stella 會在儲存前逐一檢查，並修好看起來不對的地方。你已有的檢視和 App 照常使用。" },
          { title: "全速執行的遊戲", text: "Stella 做的遊戲現在直接在你的顯示卡上執行，支援鍵盤和手把，並能可靠地儲存你的進度。" },
          { title: "上手更容易", text: "在小螢幕上，你的第一個問題會一直顯示；你可以直接在下載頁面選好第一個任務；如果第一個請求沒有得到回答，點一下就能重試。" },
        ],
        more: [
          "Stella 回答裡的圖表、表格和按鈕使用與檢視相同的控制項。",
          "長清單捲動更快了，因為 Stella 只繪製螢幕上顯示的部分。",
          "網頁和 HTML 檢視捲動流暢，固定在螢幕上的按鈕在捲動時也能正常使用。",
          "語音輸入的訊息在傳送時會一直顯示。",
          "更新切換得更順暢，在 Windows 上你自己的變更也會更快生效。",
        ],
      },
      ko: {
        title: "원래 있던 것처럼 자연스러운 뷰",
        summary: "새 뷰와 앱은 Stella 고유의 컨트롤을 사용하고, 게임은 그래픽 카드에서 바로 실행되며, 시작하기도 더 쉬워졌습니다.",
        highlights: [
          { title: "원래 있던 것처럼 자연스러운 뷰", text: "새 뷰와 앱은 이제 Stella 고유의 컨트롤로 만들어져 바로 열리고, 부드럽게 스크롤되며, 컴퓨터에 자연스럽게 어울립니다. Stella는 저장하기 전에 하나하나 확인하고 이상해 보이는 부분을 고칩니다. 이미 있는 뷰와 앱은 지금처럼 그대로 작동합니다." },
          { title: "최고 속도로 실행되는 게임", text: "Stella가 만든 게임이 이제 그래픽 카드에서 바로 실행되고, 키보드와 컨트롤러 입력을 받으며, 진행 상황을 안정적으로 저장합니다." },
          { title: "더 쉬운 시작", text: "작은 화면에서도 첫 질문이 계속 보이고, 다운로드 페이지에서 바로 첫 작업을 고를 수 있으며, 첫 요청이 답 없이 끝나면 클릭 한 번으로 다시 시도할 수 있습니다." },
        ],
        more: [
          "Stella 답변 안의 차트, 표, 버튼이 뷰와 같은 컨트롤을 사용합니다.",
          "긴 목록이 더 빠르게 스크롤됩니다. Stella가 화면에 보이는 부분만 그리기 때문입니다.",
          "웹 페이지와 HTML 뷰가 부드럽게 스크롤되고, 화면에 고정된 버튼도 스크롤하는 동안 계속 작동합니다.",
          "음성으로 입력한 메시지가 보내는 동안에도 계속 보입니다.",
          "업데이트가 더 매끄럽게 적용되고, Windows에서는 직접 바꾼 내용이 더 빨리 반영됩니다.",
        ],
      },
      pl: {
        title: "Widoki jak wbudowane",
        summary: "Nowe widoki i aplikacje korzystają z własnych elementów sterujących Stelli, gry działają bezpośrednio na twojej karcie graficznej, a start jest łatwiejszy.",
        highlights: [
          { title: "Widoki jak wbudowane", text: "Nowe widoki i aplikacje powstają teraz z własnych elementów sterujących Stelli, więc otwierają się od razu, przewijają się płynnie i wyglądają na twoim komputerze jak u siebie. Stella sprawdza każdy przed zapisaniem i poprawia to, co wygląda źle. Widoki i aplikacje, które już masz, działają tak jak dotąd." },
          { title: "Gry na pełnych obrotach", text: "Gry tworzone przez Stellę działają teraz bezpośrednio na twojej karcie graficznej, obsługują klawiaturę i kontroler i niezawodnie zapisują postępy." },
          { title: "Łatwiejszy start", text: "Twoje pierwsze pytanie zostaje na widoku na małych ekranach, pierwsze zadanie możesz wybrać od razu na stronie pobierania, a jeśli twoja pierwsza prośba skończy się bez odpowiedzi, możesz spróbować ponownie jednym kliknięciem." },
        ],
        more: [
          "Wykresy, tabele i przyciski w odpowiedziach Stelli korzystają z tych samych elementów sterujących co widoki.",
          "Długie listy przewijają się szybciej, bo Stella rysuje tylko to, co widać na ekranie.",
          "Strony internetowe i widoki HTML przewijają się płynnie, a przyciski przypięte do ekranu działają podczas przewijania.",
          "Podyktowane wiadomości pozostają widoczne podczas wysyłania.",
          "Aktualizacje wchodzą płynniej, a na Windowsie twoje własne zmiany są uwzględniane szybciej.",
        ],
      },
      sv: {
        title: "Vyer som känns inbyggda",
        summary: "Nya vyer och appar använder Stellas egna kontroller, spel körs direkt på ditt grafikkort och det är lättare att komma igång.",
        highlights: [
          { title: "Vyer som känns inbyggda", text: "Nya vyer och appar byggs nu av Stellas egna kontroller, så de öppnas direkt, scrollar mjukt och känns hemma på din dator. Stella kontrollerar varje vy innan den sparas och rättar det som ser fel ut. Vyer och appar du redan har fungerar som förut." },
          { title: "Spel i full fart", text: "Spel som Stella gör körs nu direkt på ditt grafikkort, tar emot tangentbord och handkontroll och sparar dina framsteg pålitligt." },
          { title: "Lättare att komma igång", text: "Din första fråga syns kvar på små skärmar, du kan välja en första uppgift direkt på nedladdningssidan, och om din första förfrågan slutar utan svar kan du försöka igen med ett klick." },
        ],
        more: [
          "Diagram, tabeller och knappar i Stellas svar använder samma kontroller som vyer.",
          "Långa listor scrollar snabbare, eftersom Stella bara ritar det som syns på skärmen.",
          "Webbsidor och HTML-vyer scrollar mjukt, och knappar som ligger kvar på skärmen fungerar medan du scrollar.",
          "Dikterade meddelanden syns kvar medan de skickas.",
          "Uppdateringar byts in smidigare, och på Windows plockas dina egna ändringar upp tidigare.",
        ],
      },
      nb: {
        title: "Visninger som føles innebygd",
        summary: "Nye visninger og apper bruker Stellas egne kontroller, spill kjører rett på grafikkortet ditt, og det er enklere å komme i gang.",
        highlights: [
          { title: "Visninger som føles innebygd", text: "Nye visninger og apper lages nå av Stellas egne kontroller, så de åpnes med en gang, ruller jevnt og ser hjemme ut på datamaskinen din. Stella sjekker hver av dem før de lagres, og retter det som ser feil ut. Visninger og apper du allerede har, virker som før." },
          { title: "Spill i full fart", text: "Spill Stella lager, kjører nå rett på grafikkortet ditt, tar imot tastatur og spillkontroller, og lagrer fremgangen din på en pålitelig måte." },
          { title: "Enklere å komme i gang", text: "Det første spørsmålet ditt blir værende synlig på små skjermer, du kan velge en første oppgave rett på nedlastingssiden, og hvis den første forespørselen din ender uten svar, kan du prøve igjen med ett klikk." },
        ],
        more: [
          "Diagrammer, tabeller og knapper i Stellas svar bruker de samme kontrollene som visninger.",
          "Lange lister ruller raskere, fordi Stella bare tegner det som er på skjermen.",
          "Nettsider og HTML-visninger ruller jevnt, og knapper som blir liggende på skjermen, virker mens du ruller.",
          "Dikterte meldinger blir værende synlige mens de sendes.",
          "Oppdateringer går mer sømløst inn, og på Windows blir dine egne endringer fanget opp tidligere.",
        ],
      },
      da: {
        title: "Visninger, der føles indbygget",
        summary: "Nye visninger og apps bruger Stellas egne kontroller, spil kører direkte på dit grafikkort, og det er nemmere at komme i gang.",
        highlights: [
          { title: "Visninger, der føles indbygget", text: "Nye visninger og apps bygges nu af Stellas egne kontroller, så de åbner med det samme, ruller jævnt og ser hjemme ud på din computer. Stella tjekker hver af dem, før de gemmes, og retter det, der ser forkert ud. Visninger og apps, du allerede har, virker som før." },
          { title: "Spil i fuld fart", text: "Spil, som Stella laver, kører nu direkte på dit grafikkort, tager imod tastatur og controller og gemmer dine fremskridt pålideligt." },
          { title: "Nemmere at komme i gang", text: "Dit første spørgsmål bliver synligt på små skærme, du kan vælge en første opgave direkte på downloadsiden, og hvis din første anmodning ender uden svar, kan du prøve igen med ét klik." },
        ],
        more: [
          "Diagrammer, tabeller og knapper i Stellas svar bruger de samme kontroller som visninger.",
          "Lange lister ruller hurtigere, fordi Stella kun tegner det, der er på skærmen.",
          "Websider og HTML-visninger ruller jævnt, og knapper, der bliver på skærmen, virker, mens du ruller.",
          "Dikterede beskeder bliver synlige, mens de sendes.",
          "Opdateringer skifter mere glidende ind, og på Windows bliver dine egne ændringer opfanget hurtigere.",
        ],
      },
      fi: {
        title: "Näkymät, jotka tuntuvat osalta Stellaa",
        summary: "Uudet näkymät ja sovellukset käyttävät Stellan omia säätimiä, pelit toimivat suoraan näytönohjaimellasi, ja alkuun pääsee helpommin.",
        highlights: [
          { title: "Näkymät, jotka tuntuvat osalta Stellaa", text: "Uudet näkymät ja sovellukset tehdään nyt Stellan omista säätimistä, joten ne aukeavat heti, vierivät sulavasti ja näyttävät kotoisilta tietokoneellasi. Stella tarkistaa jokaisen ennen tallennusta ja korjaa sen, mikä näyttää väärältä. Jo olemassa olevat näkymät ja sovellukset toimivat kuten ennenkin." },
          { title: "Pelit täydellä vauhdilla", text: "Stellan tekemät pelit toimivat nyt suoraan näytönohjaimellasi, niitä voi ohjata näppäimistöllä ja peliohjaimella, ja ne tallentavat edistymisesi luotettavasti." },
          { title: "Helpompi alku", text: "Ensimmäinen kysymyksesi pysyy näkyvissä pienillä näytöillä, voit valita ensimmäisen tehtävän suoraan lataussivulla, ja jos ensimmäinen pyyntösi päättyy ilman vastausta, voit yrittää uudelleen yhdellä napsautuksella." },
        ],
        more: [
          "Stellan vastausten kaaviot, taulukot ja painikkeet käyttävät samoja säätimiä kuin näkymät.",
          "Pitkät luettelot vierivät nopeammin, koska Stella piirtää vain sen, mikä näkyy näytöllä.",
          "Verkkosivut ja HTML-näkymät vierivät sulavasti, ja näytöllä paikallaan pysyvät painikkeet toimivat vierittäessä.",
          "Sanellut viestit pysyvät näkyvissä lähetyksen ajan.",
          "Päivitykset vaihtuvat sujuvammin, ja Windowsissa omat muutoksesi otetaan käyttöön aiemmin.",
        ],
      },
      cs: {
        title: "Zobrazení jako vestavěná",
        summary: "Nová zobrazení a aplikace používají vlastní ovládací prvky Stelly, hry běží přímo na vaší grafické kartě a začít je snazší.",
        highlights: [
          { title: "Zobrazení jako vestavěná", text: "Nová zobrazení a aplikace se teď skládají z vlastních ovládacích prvků Stelly, takže se otevřou okamžitě, plynule se posouvají a na vašem počítači působí přirozeně. Stella každé před uložením zkontroluje a opraví, co nevypadá dobře. Zobrazení a aplikace, které už máte, fungují dál jako dřív." },
          { title: "Hry na plný výkon", text: "Hry, které Stella vytvoří, teď běží přímo na vaší grafické kartě, ovládají se klávesnicí i ovladačem a spolehlivě ukládají váš postup." },
          { title: "Snazší začátek", text: "Vaše první otázka zůstane vidět i na malých obrazovkách, první úkol si můžete vybrat přímo na stránce ke stažení, a když váš první požadavek skončí bez odpovědi, můžete to zkusit znovu jedním kliknutím." },
        ],
        more: [
          "Grafy, tabulky a tlačítka v odpovědích Stelly používají stejné ovládací prvky jako zobrazení.",
          "Dlouhé seznamy se posouvají rychleji, protože Stella vykresluje jen to, co je na obrazovce.",
          "Webové stránky a zobrazení HTML se posouvají plynule a tlačítka, která zůstávají na obrazovce, fungují i během posouvání.",
          "Nadiktované zprávy zůstávají vidět, dokud se odesílají.",
          "Aktualizace se přepínají plynuleji a ve Windows se vaše vlastní změny projeví dřív.",
        ],
      },
      el: {
        title: "Προβολές σαν ενσωματωμένες",
        summary: "Οι νέες προβολές και εφαρμογές χρησιμοποιούν τα δικά στοιχεία ελέγχου της Stella, τα παιχνίδια τρέχουν απευθείας στην κάρτα γραφικών σου και το ξεκίνημα είναι πιο εύκολο.",
        highlights: [
          { title: "Προβολές σαν ενσωματωμένες", text: "Οι νέες προβολές και εφαρμογές φτιάχνονται πλέον από τα δικά στοιχεία ελέγχου της Stella, οπότε ανοίγουν αμέσως, κυλούν ομαλά και ταιριάζουν φυσικά στον υπολογιστή σου. Η Stella ελέγχει την καθεμία πριν την αποθηκεύσει και διορθώνει ό,τι δεν φαίνεται σωστό. Οι προβολές και οι εφαρμογές που έχεις ήδη συνεχίζουν να λειτουργούν όπως πριν." },
          { title: "Παιχνίδια σε πλήρη ταχύτητα", text: "Τα παιχνίδια που φτιάχνει η Stella τρέχουν πλέον απευθείας στην κάρτα γραφικών σου, δέχονται πληκτρολόγιο και χειριστήριο και αποθηκεύουν την πρόοδό σου αξιόπιστα." },
          { title: "Πιο εύκολο ξεκίνημα", text: "Η πρώτη σου ερώτηση μένει ορατή σε μικρές οθόνες, μπορείς να διαλέξεις μια πρώτη εργασία απευθείας στη σελίδα λήψης, και αν το πρώτο σου αίτημα τελειώσει χωρίς απάντηση, μπορείς να ξαναδοκιμάσεις με ένα κλικ." },
        ],
        more: [
          "Τα γραφήματα, οι πίνακες και τα κουμπιά στις απαντήσεις της Stella χρησιμοποιούν τα ίδια στοιχεία ελέγχου με τις προβολές.",
          "Οι μεγάλες λίστες κυλούν πιο γρήγορα, γιατί η Stella σχεδιάζει μόνο ό,τι φαίνεται στην οθόνη.",
          "Οι ιστοσελίδες και οι προβολές HTML κυλούν ομαλά, και τα κουμπιά που μένουν σταθερά στην οθόνη λειτουργούν ενώ κάνεις κύλιση.",
          "Τα μηνύματα που υπαγορεύεις μένουν ορατά όσο στέλνονται.",
          "Οι ενημερώσεις εφαρμόζονται πιο ομαλά, και στα Windows οι δικές σου αλλαγές περνούν νωρίτερα.",
        ],
      },
      tr: {
        title: "Yerleşik gibi hissettiren görünümler",
        summary: "Yeni görünümler ve uygulamalar Stella'nın kendi kontrollerini kullanıyor, oyunlar doğrudan ekran kartınızda çalışıyor ve başlamak daha kolay.",
        highlights: [
          { title: "Yerleşik gibi hissettiren görünümler", text: "Yeni görünümler ve uygulamalar artık Stella'nın kendi kontrolleriyle yapılıyor; bu yüzden anında açılıyor, akıcı kayıyor ve bilgisayarınızda doğal duruyor. Stella her birini kaydetmeden önce kontrol ediyor ve yanlış görünen yerleri düzeltiyor. Zaten sahip olduğunuz görünümler ve uygulamalar eskisi gibi çalışmaya devam ediyor." },
          { title: "Tam hızda oyunlar", text: "Stella'nın yaptığı oyunlar artık doğrudan ekran kartınızda çalışıyor, klavye ve oyun kumandasıyla oynanıyor ve ilerlemenizi güvenilir şekilde kaydediyor." },
          { title: "Daha kolay bir başlangıç", text: "İlk sorunuz küçük ekranlarda görünür kalıyor, indirme sayfasında doğrudan bir ilk görev seçebiliyorsunuz ve ilk isteğiniz yanıtsız biterse tek tıkla yeniden deneyebiliyorsunuz." },
        ],
        more: [
          "Stella'nın yanıtlarındaki grafikler, tablolar ve düğmeler görünümlerle aynı kontrolleri kullanıyor.",
          "Uzun listeler daha hızlı kayıyor, çünkü Stella yalnızca ekranda olanı çiziyor.",
          "Web sayfaları ve HTML görünümleri akıcı kayıyor, ekranda sabit kalan düğmeler de kaydırırken çalışmaya devam ediyor.",
          "Dikte edilen mesajlar gönderilirken görünür kalıyor.",
          "Güncellemeler daha sorunsuz geçiyor ve Windows'ta kendi değişiklikleriniz daha erken algılanıyor.",
        ],
      },
      ro: {
        title: "Vizualizări care par parte din Stella",
        summary: "Noile vizualizări și aplicații folosesc controalele Stellei, jocurile rulează direct pe placa ta grafică, iar începutul e mai ușor.",
        highlights: [
          { title: "Vizualizări care par parte din Stella", text: "Noile vizualizări și aplicații sunt făcute acum din controalele proprii ale Stellei, așa că se deschid instant, se derulează lin și arată ca acasă pe computerul tău. Stella o verifică pe fiecare înainte s-o salveze și repară ce nu arată bine. Vizualizările și aplicațiile pe care le ai deja funcționează la fel ca înainte." },
          { title: "Jocuri la viteză maximă", text: "Jocurile făcute de Stella rulează acum direct pe placa ta grafică, răspund la tastatură și controller și îți salvează progresul fără probleme." },
          { title: "Un început mai ușor", text: "Prima ta întrebare rămâne la vedere pe ecranele mici, poți alege o primă sarcină direct pe pagina de descărcare, iar dacă prima ta cerere se termină fără răspuns, poți încerca din nou cu un clic." },
        ],
        more: [
          "Graficele, tabelele și butoanele din răspunsurile Stellei folosesc aceleași controale ca vizualizările.",
          "Listele lungi se derulează mai repede, pentru că Stella desenează doar ce e pe ecran.",
          "Paginile web și vizualizările HTML se derulează lin, iar butoanele care rămân fixe pe ecran funcționează în timp ce derulezi.",
          "Mesajele dictate rămân vizibile cât se trimit.",
          "Actualizările se aplică mai lin, iar pe Windows modificările tale sunt preluate mai devreme.",
        ],
      },
      hu: {
        title: "Nézetek, mintha mindig is ott lettek volna",
        summary: "Az új nézetek és alkalmazások a Stella saját vezérlőit használják, a játékok közvetlenül a videókártyádon futnak, és könnyebb az indulás.",
        highlights: [
          { title: "Nézetek, mintha mindig is ott lettek volna", text: "Az új nézetek és alkalmazások mostantól a Stella saját vezérlőiből készülnek, így azonnal megnyílnak, simán görögnek, és otthonosan festenek a számítógépeden. A Stella mentés előtt mindegyiket ellenőrzi, és kijavítja, ami rosszul néz ki. A meglévő nézeteid és alkalmazásaid ugyanúgy működnek, mint eddig." },
          { title: "Játékok teljes sebességgel", text: "A Stella által készített játékok mostantól közvetlenül a videókártyádon futnak, kezelik a billentyűzetet és a kontrollert, és megbízhatóan mentik az előrehaladásodat." },
          { title: "Könnyebb kezdés", text: "Az első kérdésed kis képernyőn is látható marad, a letöltési oldalon rögtön választhatsz egy első feladatot, és ha az első kérésed válasz nélkül ér véget, egy kattintással újrapróbálhatod." },
        ],
        more: [
          "A Stella válaszaiban lévő diagramok, táblázatok és gombok ugyanazokat a vezérlőket használják, mint a nézetek.",
          "A hosszú listák gyorsabban görögnek, mert a Stella csak azt rajzolja ki, ami a képernyőn van.",
          "A weboldalak és a HTML-nézetek simán görögnek, a képernyőn rögzített gombok pedig görgetés közben is működnek.",
          "A diktált üzenetek küldés közben is láthatók maradnak.",
          "A frissítések simábban állnak át, Windowson pedig hamarabb érvényesülnek a saját módosításaid.",
        ],
      },
      ar: {
        title: "طرق عرض تبدو جزءًا من Stella",
        summary: "طرق العرض والتطبيقات الجديدة تستخدم عناصر التحكم الخاصة بـStella، والألعاب تعمل مباشرة على بطاقة الرسومات لديك، والبدء صار أسهل.",
        highlights: [
          { title: "طرق عرض تبدو جزءًا من Stella", text: "طرق العرض والتطبيقات الجديدة تُبنى الآن من عناصر التحكم الخاصة بـStella، لذلك تُفتح فورًا وتتمرّر بسلاسة وتبدو مألوفة على جهازك. تتحقق Stella من كل واحدة قبل حفظها وتصلح ما يبدو خاطئًا. طرق العرض والتطبيقات الموجودة لديك تبقى تعمل كما هي." },
          { title: "ألعاب بأقصى سرعة", text: "الألعاب التي تصنعها Stella تعمل الآن مباشرة على بطاقة الرسومات لديك، وتستجيب للوحة المفاتيح ويد التحكم، وتحفظ تقدّمك بشكل موثوق." },
          { title: "بداية أسهل", text: "يبقى سؤالك الأول ظاهرًا على الشاشات الصغيرة، ويمكنك اختيار أول مهمة مباشرة من صفحة التنزيل، وإذا انتهى طلبك الأول دون إجابة يمكنك المحاولة مجددًا بنقرة واحدة." },
        ],
        more: [
          "الرسوم البيانية والجداول والأزرار داخل إجابات Stella تستخدم عناصر التحكم نفسها التي تستخدمها طرق العرض.",
          "القوائم الطويلة تتمرّر أسرع، لأن Stella ترسم فقط ما يظهر على الشاشة.",
          "صفحات الويب وطرق عرض HTML تتمرّر بسلاسة، والأزرار الثابتة على الشاشة تظل تعمل أثناء التمرير.",
          "الرسائل المُملاة تبقى ظاهرة أثناء إرسالها.",
          "التحديثات تُطبَّق بسلاسة أكبر، وعلى Windows تُلتقط تعديلاتك الخاصة أسرع.",
        ],
      },
      hi: {
        title: "ऐसे व्यू जो Stella का हिस्सा लगें",
        summary: "नए व्यू और ऐप Stella के अपने कंट्रोल इस्तेमाल करते हैं, गेम सीधे आपके ग्राफ़िक्स कार्ड पर चलते हैं, और शुरुआत करना आसान है।",
        highlights: [
          { title: "ऐसे व्यू जो Stella का हिस्सा लगें", text: "नए व्यू और ऐप अब Stella के अपने कंट्रोल से बनते हैं, इसलिए वे तुरंत खुलते हैं, आराम से स्क्रॉल होते हैं और आपके कंप्यूटर पर बिल्कुल अपने लगते हैं। Stella हर एक को सेव करने से पहले जाँचती है और जो गलत दिखे उसे ठीक करती है। आपके पहले से मौजूद व्यू और ऐप पहले की तरह चलते रहते हैं।" },
          { title: "पूरी रफ़्तार से गेम", text: "Stella के बनाए गेम अब सीधे आपके ग्राफ़िक्स कार्ड पर चलते हैं, कीबोर्ड और कंट्रोलर से खेले जा सकते हैं, और आपकी प्रगति भरोसे से सेव करते हैं।" },
          { title: "आसान शुरुआत", text: "छोटी स्क्रीन पर आपका पहला सवाल दिखता रहता है, आप डाउनलोड पेज पर ही पहला काम चुन सकते हैं, और अगर आपका पहला अनुरोध बिना जवाब के खत्म हो जाए तो एक क्लिक में फिर से कोशिश कर सकते हैं।" },
        ],
        more: [
          "Stella के जवाबों में चार्ट, टेबल और बटन वही कंट्रोल इस्तेमाल करते हैं जो व्यू करते हैं।",
          "लंबी सूचियाँ तेज़ी से स्क्रॉल होती हैं, क्योंकि Stella सिर्फ़ वही बनाती है जो स्क्रीन पर दिख रहा है।",
          "वेब पेज और HTML व्यू आराम से स्क्रॉल होते हैं, और स्क्रीन पर टिके रहने वाले बटन स्क्रॉल करते समय भी काम करते हैं।",
          "बोलकर लिखे गए मैसेज भेजे जाते समय दिखते रहते हैं।",
          "अपडेट ज़्यादा आसानी से लागू होते हैं, और Windows पर आपके अपने बदलाव जल्दी लागू होते हैं।",
        ],
      },
      id: {
        title: "Tampilan yang terasa menyatu",
        summary: "Tampilan dan aplikasi baru memakai kontrol Stella sendiri, game berjalan langsung di kartu grafis kamu, dan memulai jadi lebih mudah.",
        highlights: [
          { title: "Tampilan yang terasa menyatu", text: "Tampilan dan aplikasi baru kini dibuat dari kontrol Stella sendiri, jadi langsung terbuka, menggulir dengan mulus, dan terasa pas di komputer kamu. Stella memeriksa masing-masing sebelum menyimpannya dan memperbaiki yang terlihat salah. Tampilan dan aplikasi yang sudah kamu punya tetap berfungsi seperti biasa." },
          { title: "Game dengan kecepatan penuh", text: "Game yang dibuat Stella kini berjalan langsung di kartu grafis kamu, bisa dimainkan dengan keyboard dan controller, dan menyimpan progres kamu dengan andal." },
          { title: "Awal yang lebih mudah", text: "Pertanyaan pertama kamu tetap terlihat di layar kecil, kamu bisa memilih tugas pertama langsung di halaman unduhan, dan kalau permintaan pertama kamu berakhir tanpa jawaban, kamu bisa mencoba lagi dengan sekali klik." },
        ],
        more: [
          "Grafik, tabel, dan tombol di dalam jawaban Stella memakai kontrol yang sama dengan tampilan.",
          "Daftar panjang menggulir lebih cepat, karena Stella hanya menggambar yang ada di layar.",
          "Halaman web dan tampilan HTML menggulir dengan mulus, dan tombol yang tetap di layar tetap berfungsi saat kamu menggulir.",
          "Pesan yang didiktekan tetap terlihat selama dikirim.",
          "Pembaruan terpasang lebih mulus, dan di Windows perubahan kamu sendiri diterapkan lebih cepat.",
        ],
      },
      vi: {
        title: "Chế độ xem như có sẵn trong Stella",
        summary: "Chế độ xem và ứng dụng mới dùng các điều khiển riêng của Stella, trò chơi chạy thẳng trên card đồ họa của bạn, và bắt đầu dễ hơn.",
        highlights: [
          { title: "Chế độ xem như có sẵn trong Stella", text: "Chế độ xem và ứng dụng mới giờ được tạo từ các điều khiển riêng của Stella, nên mở ngay lập tức, cuộn mượt và trông thật tự nhiên trên máy tính của bạn. Stella kiểm tra từng cái trước khi lưu và sửa những chỗ trông chưa đúng. Chế độ xem và ứng dụng bạn đã có vẫn hoạt động như cũ." },
          { title: "Trò chơi chạy hết tốc lực", text: "Trò chơi Stella tạo giờ chạy thẳng trên card đồ họa của bạn, nhận bàn phím và tay cầm, và lưu tiến trình của bạn một cách đáng tin cậy." },
          { title: "Bắt đầu dễ hơn", text: "Câu hỏi đầu tiên của bạn luôn hiện trên màn hình nhỏ, bạn có thể chọn việc đầu tiên ngay trên trang tải xuống, và nếu yêu cầu đầu tiên kết thúc mà không có câu trả lời, bạn có thể thử lại chỉ với một cú nhấp." },
        ],
        more: [
          "Biểu đồ, bảng và nút trong câu trả lời của Stella dùng cùng các điều khiển như chế độ xem.",
          "Danh sách dài cuộn nhanh hơn, vì Stella chỉ vẽ những gì đang hiện trên màn hình.",
          "Trang web và chế độ xem HTML cuộn mượt, và các nút luôn nằm trên màn hình vẫn hoạt động khi bạn cuộn.",
          "Tin nhắn đọc bằng giọng nói vẫn hiện trong lúc đang gửi.",
          "Bản cập nhật chuyển sang mượt hơn, và trên Windows các thay đổi của chính bạn được nhận sớm hơn.",
        ],
      },
      th: {
        title: "มุมมองที่รู้สึกเหมือนมีมาในตัว",
        summary: "มุมมองและแอปใหม่ใช้ตัวควบคุมของ Stella เอง เกมรันบนการ์ดจอของคุณโดยตรง และเริ่มต้นใช้งานได้ง่ายขึ้น",
        highlights: [
          { title: "มุมมองที่รู้สึกเหมือนมีมาในตัว", text: "มุมมองและแอปใหม่ตอนนี้สร้างจากตัวควบคุมของ Stella เอง จึงเปิดได้ทันที เลื่อนได้ลื่น และดูกลมกลืนกับคอมพิวเตอร์ของคุณ Stella ตรวจแต่ละอันก่อนบันทึกและแก้สิ่งที่ดูผิด มุมมองและแอปที่คุณมีอยู่แล้วยังใช้งานได้เหมือนเดิม" },
          { title: "เกมเต็มความเร็ว", text: "เกมที่ Stella สร้างตอนนี้รันบนการ์ดจอของคุณโดยตรง รับคีย์บอร์ดและจอยได้ และบันทึกความคืบหน้าของคุณได้อย่างเชื่อถือได้" },
          { title: "เริ่มต้นง่ายขึ้น", text: "คำถามแรกของคุณยังมองเห็นได้บนหน้าจอเล็ก คุณเลือกงานแรกได้ตั้งแต่หน้าดาวน์โหลด และถ้าคำขอแรกจบลงโดยไม่มีคำตอบ ก็ลองใหม่ได้ในคลิกเดียว" },
        ],
        more: [
          "แผนภูมิ ตาราง และปุ่มในคำตอบของ Stella ใช้ตัวควบคุมเดียวกับมุมมอง",
          "รายการยาว ๆ เลื่อนได้เร็วขึ้น เพราะ Stella วาดเฉพาะส่วนที่อยู่บนหน้าจอ",
          "หน้าเว็บและมุมมอง HTML เลื่อนได้ลื่น และปุ่มที่ค้างอยู่บนหน้าจอยังใช้งานได้ขณะเลื่อน",
          "ข้อความที่พูดใส่ยังแสดงอยู่ระหว่างกำลังส่ง",
          "การอัปเดตสลับเข้ามาได้ราบรื่นขึ้น และบน Windows การเปลี่ยนแปลงของคุณเองจะถูกนำไปใช้เร็วขึ้น",
        ],
      },
      he: {
        title: "תצוגות שמרגישות חלק מ-Stella",
        summary: "תצוגות ואפליקציות חדשות משתמשות בפקדים של Stella עצמה, משחקים רצים ישירות על כרטיס המסך שלך, וקל יותר להתחיל.",
        highlights: [
          { title: "תצוגות שמרגישות חלק מ-Stella", text: "תצוגות ואפליקציות חדשות בנויות עכשיו מהפקדים של Stella עצמה, ולכן הן נפתחות מיד, נגללות בצורה חלקה ומרגישות בבית במחשב שלך. Stella בודקת כל אחת לפני השמירה ומתקנת את מה שנראה לא נכון. תצוגות ואפליקציות שכבר יש לך ממשיכות לעבוד כמו קודם." },
          { title: "משחקים במהירות מלאה", text: "משחקים ש-Stella יוצרת רצים עכשיו ישירות על כרטיס המסך שלך, מקבלים קלט ממקלדת ומשלט, ושומרים את ההתקדמות שלך באופן אמין." },
          { title: "התחלה קלה יותר", text: "השאלה הראשונה שלך נשארת גלויה במסכים קטנים, אפשר לבחור משימה ראשונה ישירות בדף ההורדה, ואם הבקשה הראשונה שלך מסתיימת בלי תשובה, אפשר לנסות שוב בלחיצה אחת." },
        ],
        more: [
          "תרשימים, טבלאות וכפתורים בתוך התשובות של Stella משתמשים באותם פקדים כמו התצוגות.",
          "רשימות ארוכות נגללות מהר יותר, כי Stella מציירת רק את מה שמופיע על המסך.",
          "דפי אינטרנט ותצוגות HTML נגללים בצורה חלקה, וכפתורים שנשארים קבועים על המסך ממשיכים לעבוד בזמן הגלילה.",
          "הודעות שהוכתבו נשארות גלויות בזמן השליחה.",
          "עדכונים נכנסים בצורה חלקה יותר, וב-Windows השינויים שלך נקלטים מוקדם יותר.",
        ],
      },
    },
  },
  {
    date: "2026-12-13",
    release: 109,
    at: "2026-12-13T14:45:53.300Z",
    title: "Updates without restarting",
    summary: "Most updates now switch in while Stella stays open, and they download only what changed.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      { title: "Updates without restarting", text: "Most updates now switch in while Stella stays open, keeping your window and your chat right where they were, on Mac, Windows and Linux. The first update after this one still restarts Stella once." },
      { title: "Smaller update downloads", text: "Updates now download only what changed instead of all of Stella. The first update after this one still downloads in full." },
    ],
    more: [
      "The long list of app connectors is gone from Connectors. Google, email and the connections you add yourself stay. If you see Reconnect Gmail, press it once to keep Gmail working.",
      "Pictures in a chat you take back from the cloud now work with every model.",
      "Apps made on another of your computers open from their chat card and from restored tabs.",
    ],
    translations: {
      es: {
        title: "Actualizaciones sin reiniciar",
        summary: "La mayoría de las actualizaciones ahora se aplican mientras Stella sigue abierta, y solo descargan lo que cambió.",
        highlights: [
          { title: "Actualizaciones sin reiniciar", text: "La mayoría de las actualizaciones ahora se aplican mientras Stella sigue abierta, y tu ventana y tu chat quedan justo donde estaban, en Mac, Windows y Linux. La primera actualización después de esta todavía reinicia Stella una vez." },
          { title: "Descargas de actualización más pequeñas", text: "Las actualizaciones ahora descargan solo lo que cambió, no toda Stella. La primera actualización después de esta todavía se descarga completa." },
        ],
        more: [
          "La larga lista de conectores de apps ya no aparece en Conectores. Google, el correo y las conexiones que añades tú se quedan. Si ves Volver a conectar Gmail, púlsalo una vez para que Gmail siga funcionando.",
          "Las imágenes de un chat que recuperas de la nube ahora funcionan con todos los modelos.",
          "Las apps creadas en otro de tus ordenadores se abren desde su tarjeta en el chat y desde las pestañas restauradas.",
        ],
      },
      fr: {
        title: "Des mises à jour sans redémarrage",
        summary: "La plupart des mises à jour s'installent désormais pendant que Stella reste ouverte, et ne téléchargent que ce qui a changé.",
        highlights: [
          { title: "Des mises à jour sans redémarrage", text: "La plupart des mises à jour s'installent désormais pendant que Stella reste ouverte, et votre fenêtre comme votre discussion restent là où elles étaient, sur Mac, Windows et Linux. La première mise à jour après celle-ci redémarre encore Stella une fois." },
          { title: "Des téléchargements de mise à jour plus légers", text: "Les mises à jour ne téléchargent désormais que ce qui a changé, et non tout Stella. La première mise à jour après celle-ci se télécharge encore en entier." },
        ],
        more: [
          "La longue liste de connecteurs d'applications disparaît de Connecteurs. Google, l'e-mail et les connexions que vous ajoutez vous-même restent. Si vous voyez Reconnecter Gmail, appuyez dessus une fois pour que Gmail continue de fonctionner.",
          "Les images d'une discussion que vous reprenez depuis le cloud fonctionnent désormais avec tous les modèles.",
          "Les apps créées sur un autre de vos ordinateurs s'ouvrent depuis leur carte dans la discussion et depuis les onglets restaurés.",
        ],
      },
      de: {
        title: "Updates ohne Neustart",
        summary: "Die meisten Updates werden jetzt eingespielt, während Stella geöffnet bleibt, und laden nur herunter, was sich geändert hat.",
        highlights: [
          { title: "Updates ohne Neustart", text: "Die meisten Updates werden jetzt eingespielt, während Stella geöffnet bleibt, und dein Fenster und dein Chat bleiben genau, wo sie waren, auf Mac, Windows und Linux. Das erste Update nach diesem startet Stella noch einmal neu." },
          { title: "Kleinere Update-Downloads", text: "Updates laden jetzt nur herunter, was sich geändert hat, statt ganz Stella. Das erste Update nach diesem wird noch vollständig heruntergeladen." },
        ],
        more: [
          "Die lange Liste der App-Connectors ist aus Connectors verschwunden. Google, E-Mail und die Verbindungen, die du selbst hinzufügst, bleiben. Wenn du Gmail neu verbinden siehst, tippe einmal darauf, damit Gmail weiter funktioniert.",
          "Bilder in einem Chat, den du aus der Cloud zurückholst, funktionieren jetzt mit jedem Modell.",
          "Apps, die auf einem anderen deiner Computer erstellt wurden, öffnen sich über ihre Karte im Chat und aus wiederhergestellten Tabs.",
        ],
      },
      it: {
        title: "Aggiornamenti senza riavvio",
        summary: "La maggior parte degli aggiornamenti ora si applica mentre Stella resta aperta, e scarica solo ciò che è cambiato.",
        highlights: [
          { title: "Aggiornamenti senza riavvio", text: "La maggior parte degli aggiornamenti ora si applica mentre Stella resta aperta, e la tua finestra e la tua chat restano esattamente dov'erano, su Mac, Windows e Linux. Il primo aggiornamento dopo questo riavvia ancora Stella una volta." },
          { title: "Download degli aggiornamenti più leggeri", text: "Gli aggiornamenti ora scaricano solo ciò che è cambiato, non tutta Stella. Il primo aggiornamento dopo questo si scarica ancora per intero." },
        ],
        more: [
          "La lunga lista di connettori per app non c'è più in Connettori. Google, l'email e i collegamenti che aggiungi tu restano. Se vedi Ricollega Gmail, premilo una volta perché Gmail continui a funzionare.",
          "Le immagini in una chat che riprendi dal cloud ora funzionano con ogni modello.",
          "Le app create su un altro dei tuoi computer si aprono dalla loro scheda nella chat e dalle schede ripristinate.",
        ],
      },
      pt: {
        title: "Atualizações sem reiniciar",
        summary: "A maioria das atualizações agora entra enquanto a Stella continua aberta, e baixa só o que mudou.",
        highlights: [
          { title: "Atualizações sem reiniciar", text: "A maioria das atualizações agora entra enquanto a Stella continua aberta, e sua janela e seu chat ficam bem onde estavam, no Mac, Windows e Linux. A primeira atualização depois desta ainda reinicia a Stella uma vez." },
          { title: "Downloads de atualização menores", text: "As atualizações agora baixam só o que mudou, em vez da Stella inteira. A primeira atualização depois desta ainda baixa tudo." },
        ],
        more: [
          "A longa lista de conectores de apps saiu de Conectores. Google, e-mail e as conexões que você mesmo adiciona continuam. Se aparecer Reconectar Gmail, toque uma vez para o Gmail continuar funcionando.",
          "Imagens em um chat que você traz de volta da nuvem agora funcionam com todos os modelos.",
          "Apps criados em outro dos seus computadores abrem pelo cartão no chat e pelas abas restauradas.",
        ],
      },
      nl: {
        title: "Updates zonder herstart",
        summary: "De meeste updates worden nu doorgevoerd terwijl Stella open blijft, en downloaden alleen wat er veranderd is.",
        highlights: [
          { title: "Updates zonder herstart", text: "De meeste updates worden nu doorgevoerd terwijl Stella open blijft, en je venster en je chat blijven precies waar ze waren, op Mac, Windows en Linux. De eerste update na deze start Stella nog één keer opnieuw." },
          { title: "Kleinere updatedownloads", text: "Updates downloaden nu alleen wat er veranderd is, in plaats van heel Stella. De eerste update na deze wordt nog volledig gedownload." },
        ],
        more: [
          "De lange lijst met app-connectors is weg uit Connectors. Google, e-mail en de koppelingen die je zelf toevoegt blijven. Zie je Gmail opnieuw koppelen, druk er dan één keer op zodat Gmail blijft werken.",
          "Afbeeldingen in een chat die je terugneemt uit de cloud werken nu met elk model.",
          "Apps die op een andere computer van je zijn gemaakt, openen vanuit hun kaart in de chat en vanuit herstelde tabbladen.",
        ],
      },
      ru: {
        title: "Обновления без перезапуска",
        summary: "Большинство обновлений теперь устанавливаются, пока Stella остаётся открытой, и скачивают только то, что изменилось.",
        highlights: [
          { title: "Обновления без перезапуска", text: "Большинство обновлений теперь устанавливаются, пока Stella остаётся открытой, а ваше окно и чат остаются там же, где были, — на Mac, в Windows и Linux. Первое обновление после этого ещё один раз перезапустит Stella." },
          { title: "Обновления скачиваются быстрее", text: "Обновления теперь скачивают только то, что изменилось, а не всю Stella. Первое обновление после этого ещё скачается целиком." },
        ],
        more: [
          "Длинный список коннекторов для приложений убран из раздела «Коннекторы». Google, почта и подключения, которые вы добавляете сами, остаются. Если видите «Переподключить Gmail», нажмите один раз, чтобы Gmail продолжал работать.",
          "Изображения в чате, который вы забираете обратно из облака, теперь работают с любой моделью.",
          "Приложения, созданные на другом вашем компьютере, открываются из своей карточки в чате и из восстановленных вкладок.",
        ],
      },
      ja: {
        title: "再起動なしのアップデート",
        summary: "ほとんどのアップデートが Stella を開いたまま適用され、変わった部分だけをダウンロードするようになりました。",
        highlights: [
          { title: "再起動なしのアップデート", text: "ほとんどのアップデートが Stella を開いたまま適用され、ウィンドウもチャットもそのままです。Mac、Windows、Linux に対応しています。このあとの最初のアップデートでは、まだ一度だけ Stella が再起動します。" },
          { title: "アップデートのダウンロードが小さく", text: "アップデートは Stella 全体ではなく、変わった部分だけをダウンロードするようになりました。このあとの最初のアップデートは、まだ全体をダウンロードします。" },
        ],
        more: [
          "コネクタからアプリ用コネクタの長い一覧がなくなりました。Google、メール、自分で追加した接続はそのまま使えます。「Gmail を再接続」が表示されたら、一度押すと Gmail を引き続き使えます。",
          "クラウドから取り戻したチャットの画像が、どのモデルでも使えるようになりました。",
          "別のパソコンで作ったアプリが、チャットのカードや復元したタブから開けるようになりました。",
        ],
      },
      "zh-Hans": {
        title: "无需重启的更新",
        summary: "大多数更新现在会在 Stella 保持打开时完成，并且只下载有变化的部分。",
        highlights: [
          { title: "无需重启的更新", text: "大多数更新现在会在 Stella 保持打开时完成，你的窗口和聊天都留在原处，支持 Mac、Windows 和 Linux。这次之后的第一次更新仍会重启 Stella 一次。" },
          { title: "更新下载更小", text: "更新现在只下载有变化的部分，而不是整个 Stella。这次之后的第一次更新仍会完整下载。" },
        ],
        more: [
          "连接器里那份很长的应用连接器列表已经移除。Google、邮件和你自己添加的连接都会保留。如果看到“重新连接 Gmail”，点一次即可让 Gmail 继续使用。",
          "从云端取回的聊天里的图片，现在所有模型都能用。",
          "在你另一台电脑上做的应用，可以从聊天里的卡片和恢复的标签页打开。",
        ],
      },
      "zh-Hant": {
        title: "不需重新啟動的更新",
        summary: "大多數更新現在會在 Stella 保持開啟時完成，而且只下載有變動的部分。",
        highlights: [
          { title: "不需重新啟動的更新", text: "大多數更新現在會在 Stella 保持開啟時完成，你的視窗和聊天都留在原處，支援 Mac、Windows 和 Linux。這次之後的第一次更新仍會重新啟動 Stella 一次。" },
          { title: "更新下載更小", text: "更新現在只下載有變動的部分，而不是整個 Stella。這次之後的第一次更新仍會完整下載。" },
        ],
        more: [
          "連接器裡那份很長的 App 連接器清單已經移除。Google、郵件和你自己加入的連線都會保留。如果看到「重新連結 Gmail」，點一次即可讓 Gmail 繼續使用。",
          "從雲端取回的聊天裡的圖片，現在所有模型都能用。",
          "在你另一台電腦上做的 App，可以從聊天裡的卡片和還原的分頁開啟。",
        ],
      },
      ko: {
        title: "재시작 없는 업데이트",
        summary: "이제 대부분의 업데이트가 Stella를 연 채로 적용되고, 바뀐 부분만 다운로드합니다.",
        highlights: [
          { title: "재시작 없는 업데이트", text: "이제 대부분의 업데이트가 Stella를 연 채로 적용되며, 창과 채팅이 그대로 유지됩니다. Mac, Windows, Linux 모두 해당됩니다. 이번 업데이트 다음의 첫 업데이트는 아직 Stella를 한 번 재시작합니다." },
          { title: "더 작은 업데이트 다운로드", text: "업데이트가 이제 Stella 전체가 아니라 바뀐 부분만 다운로드합니다. 이번 업데이트 다음의 첫 업데이트는 아직 전체를 다운로드합니다." },
        ],
        more: [
          "커넥터에서 긴 앱 커넥터 목록이 없어졌습니다. Google, 이메일, 직접 추가한 연결은 그대로 남습니다. 'Gmail 다시 연결'이 보이면 한 번 눌러 Gmail을 계속 사용하세요.",
          "클라우드에서 다시 가져온 채팅의 이미지가 이제 모든 모델에서 작동합니다.",
          "다른 컴퓨터에서 만든 앱이 채팅의 카드와 복원된 탭에서 열립니다.",
        ],
      },
      pl: {
        title: "Aktualizacje bez ponownego uruchamiania",
        summary: "Większość aktualizacji instaluje się teraz, gdy Stella pozostaje otwarta, i pobiera tylko to, co się zmieniło.",
        highlights: [
          { title: "Aktualizacje bez ponownego uruchamiania", text: "Większość aktualizacji instaluje się teraz, gdy Stella pozostaje otwarta, a twoje okno i czat zostają dokładnie tam, gdzie były, na Macu, Windowsie i Linuksie. Pierwsza aktualizacja po tej jeszcze raz uruchomi Stellę ponownie." },
          { title: "Mniejsze pobieranie aktualizacji", text: "Aktualizacje pobierają teraz tylko to, co się zmieniło, a nie całą Stellę. Pierwsza aktualizacja po tej pobierze się jeszcze w całości." },
        ],
        more: [
          "Długa lista łączników aplikacji zniknęła z Łączników. Google, e-mail i połączenia dodane przez ciebie zostają. Jeśli widzisz Połącz Gmaila ponownie, naciśnij to raz, żeby Gmail dalej działał.",
          "Obrazy w czacie przejętym z powrotem z chmury działają teraz z każdym modelem.",
          "Aplikacje utworzone na innym twoim komputerze otwierają się z karty w czacie i z przywróconych kart.",
        ],
      },
      sv: {
        title: "Uppdateringar utan omstart",
        summary: "De flesta uppdateringar installeras nu medan Stella är öppen, och laddar bara ner det som har ändrats.",
        highlights: [
          { title: "Uppdateringar utan omstart", text: "De flesta uppdateringar installeras nu medan Stella är öppen, och ditt fönster och din chatt stannar precis där de var, på Mac, Windows och Linux. Den första uppdateringen efter den här startar fortfarande om Stella en gång." },
          { title: "Mindre uppdateringsnedladdningar", text: "Uppdateringar laddar nu bara ner det som har ändrats i stället för hela Stella. Den första uppdateringen efter den här laddas fortfarande ner i sin helhet." },
        ],
        more: [
          "Den långa listan med appanslutningar är borta från Anslutningar. Google, e-post och anslutningar du lägger till själv finns kvar. Om du ser Anslut Gmail igen, tryck på det en gång så att Gmail fortsätter att fungera.",
          "Bilder i en chatt som du tar tillbaka från molnet fungerar nu med alla modeller.",
          "Appar som gjorts på en annan av dina datorer öppnas från sitt kort i chatten och från återställda flikar.",
        ],
      },
      nb: {
        title: "Oppdateringer uten omstart",
        summary: "De fleste oppdateringer installeres nå mens Stella er åpen, og laster bare ned det som er endret.",
        highlights: [
          { title: "Oppdateringer uten omstart", text: "De fleste oppdateringer installeres nå mens Stella er åpen, og vinduet og chatten din blir værende akkurat der de var, på Mac, Windows og Linux. Den første oppdateringen etter denne starter fortsatt Stella på nytt én gang." },
          { title: "Mindre oppdateringsnedlastinger", text: "Oppdateringer laster nå bare ned det som er endret, i stedet for hele Stella. Den første oppdateringen etter denne lastes fortsatt ned i sin helhet." },
        ],
        more: [
          "Den lange listen med apptilkoblinger er borte fra Tilkoblinger. Google, e-post og tilkoblingene du legger til selv, blir værende. Ser du Koble til Gmail på nytt, trykk på det én gang så Gmail fortsetter å virke.",
          "Bilder i en chat du tar tilbake fra skyen, virker nå med alle modeller.",
          "Apper laget på en annen av datamaskinene dine åpnes fra kortet sitt i chatten og fra gjenopprettede faner.",
        ],
      },
      da: {
        title: "Opdateringer uden genstart",
        summary: "De fleste opdateringer installeres nu, mens Stella er åben, og henter kun det, der er ændret.",
        highlights: [
          { title: "Opdateringer uden genstart", text: "De fleste opdateringer installeres nu, mens Stella er åben, og dit vindue og din chat bliver lige der, hvor de var, på Mac, Windows og Linux. Den første opdatering efter denne genstarter stadig Stella én gang." },
          { title: "Mindre opdateringsdownloads", text: "Opdateringer henter nu kun det, der er ændret, i stedet for hele Stella. Den første opdatering efter denne hentes stadig helt." },
        ],
        more: [
          "Den lange liste med appforbindelser er væk fra Forbindelser. Google, e-mail og de forbindelser, du selv tilføjer, bliver. Ser du Forbind Gmail igen, så tryk på det én gang, så Gmail bliver ved med at virke.",
          "Billeder i en chat, du tager tilbage fra skyen, virker nu med alle modeller.",
          "Apps lavet på en anden af dine computere åbner fra deres kort i chatten og fra gendannede faner.",
        ],
      },
      fi: {
        title: "Päivitykset ilman uudelleenkäynnistystä",
        summary: "Useimmat päivitykset asentuvat nyt Stellan pysyessä auki, ja ne lataavat vain sen, mikä on muuttunut.",
        highlights: [
          { title: "Päivitykset ilman uudelleenkäynnistystä", text: "Useimmat päivitykset asentuvat nyt Stellan pysyessä auki, ja ikkunasi ja keskustelusi pysyvät juuri siellä, missä ne olivat, Macilla, Windowsilla ja Linuxilla. Tämän jälkeinen ensimmäinen päivitys käynnistää Stellan vielä kerran uudelleen." },
          { title: "Pienemmät päivityslataukset", text: "Päivitykset lataavat nyt vain sen, mikä on muuttunut, eivät koko Stellaa. Tämän jälkeinen ensimmäinen päivitys ladataan vielä kokonaan." },
        ],
        more: [
          "Pitkä sovellusliitäntöjen luettelo on poistunut Liitännöistä. Google, sähköposti ja itse lisäämäsi yhteydet säilyvät. Jos näet Yhdistä Gmail uudelleen, paina sitä kerran, niin Gmail toimii edelleen.",
          "Kuvat keskustelussa, jonka otat takaisin pilvestä, toimivat nyt kaikilla malleilla.",
          "Toisella tietokoneellasi tehdyt sovellukset avautuvat keskustelun kortista ja palautetuista välilehdistä.",
        ],
      },
      cs: {
        title: "Aktualizace bez restartu",
        summary: "Většina aktualizací se teď nainstaluje, zatímco Stella zůstává otevřená, a stahuje jen to, co se změnilo.",
        highlights: [
          { title: "Aktualizace bez restartu", text: "Většina aktualizací se teď nainstaluje, zatímco Stella zůstává otevřená, a vaše okno i chat zůstanou přesně tam, kde byly, na Macu, Windows i Linuxu. První aktualizace po této ještě jednou Stellu restartuje." },
          { title: "Menší stahování aktualizací", text: "Aktualizace teď stahují jen to, co se změnilo, ne celou Stellu. První aktualizace po této se ještě stáhne celá." },
        ],
        more: [
          "Dlouhý seznam konektorů aplikací zmizel z Konektorů. Google, e-mail a připojení, která přidáte sami, zůstávají. Pokud uvidíte Znovu připojit Gmail, klepněte na to jednou, aby Gmail dál fungoval.",
          "Obrázky v chatu, který si vezmete zpět z cloudu, teď fungují s každým modelem.",
          "Aplikace vytvořené na jiném vašem počítači se otevřou z karty v chatu i z obnovených karet.",
        ],
      },
      el: {
        title: "Ενημερώσεις χωρίς επανεκκίνηση",
        summary: "Οι περισσότερες ενημερώσεις εφαρμόζονται πλέον ενώ η Stella μένει ανοιχτή, και κατεβάζουν μόνο ό,τι άλλαξε.",
        highlights: [
          { title: "Ενημερώσεις χωρίς επανεκκίνηση", text: "Οι περισσότερες ενημερώσεις εφαρμόζονται πλέον ενώ η Stella μένει ανοιχτή, και το παράθυρο και η συνομιλία σου μένουν εκεί που ήταν, σε Mac, Windows και Linux. Η πρώτη ενημέρωση μετά από αυτήν θα επανεκκινήσει ακόμη μία φορά τη Stella." },
          { title: "Μικρότερες λήψεις ενημερώσεων", text: "Οι ενημερώσεις κατεβάζουν πλέον μόνο ό,τι άλλαξε, όχι ολόκληρη τη Stella. Η πρώτη ενημέρωση μετά από αυτήν θα κατέβει ακόμη ολόκληρη." },
        ],
        more: [
          "Η μεγάλη λίστα με συνδέσεις εφαρμογών αφαιρέθηκε από τις Συνδέσεις. Το Google, το email και οι συνδέσεις που προσθέτεις εσύ μένουν. Αν δεις Επανασύνδεση Gmail, πάτησέ το μία φορά για να συνεχίσει να λειτουργεί το Gmail.",
          "Οι εικόνες σε μια συνομιλία που παίρνεις πίσω από το cloud λειτουργούν πλέον με κάθε μοντέλο.",
          "Οι εφαρμογές που φτιάχτηκαν σε άλλον υπολογιστή σου ανοίγουν από την κάρτα τους στη συνομιλία και από τις καρτέλες που επανήλθαν.",
        ],
      },
      tr: {
        title: "Yeniden başlatmadan güncellemeler",
        summary: "Çoğu güncelleme artık Stella açıkken uygulanıyor ve yalnızca değişen kısmı indiriyor.",
        highlights: [
          { title: "Yeniden başlatmadan güncellemeler", text: "Çoğu güncelleme artık Stella açıkken uygulanıyor; pencereniz ve sohbetiniz olduğu yerde kalıyor. Mac, Windows ve Linux'ta geçerli. Bundan sonraki ilk güncelleme Stella'yı yine bir kez yeniden başlatır." },
          { title: "Daha küçük güncelleme indirmeleri", text: "Güncellemeler artık Stella'nın tamamını değil, yalnızca değişen kısmı indiriyor. Bundan sonraki ilk güncelleme yine tamamen indirilir." },
        ],
        more: [
          "Uzun uygulama bağlayıcıları listesi Bağlayıcılar'dan kaldırıldı. Google, e-posta ve kendi eklediğiniz bağlantılar kalıyor. Gmail'i yeniden bağla'yı görürseniz Gmail çalışmaya devam etsin diye bir kez dokunun.",
          "Buluttan geri aldığınız bir sohbetteki görseller artık her modelle çalışıyor.",
          "Başka bir bilgisayarınızda yapılan uygulamalar sohbetteki kartlarından ve geri yüklenen sekmelerden açılıyor.",
        ],
      },
      ro: {
        title: "Actualizări fără repornire",
        summary: "Majoritatea actualizărilor se aplică acum cât Stella rămâne deschisă și descarcă doar ce s-a schimbat.",
        highlights: [
          { title: "Actualizări fără repornire", text: "Majoritatea actualizărilor se aplică acum cât Stella rămâne deschisă, iar fereastra și chatul tău rămân exact unde erau, pe Mac, Windows și Linux. Prima actualizare după aceasta mai repornește Stella o dată." },
          { title: "Descărcări de actualizări mai mici", text: "Actualizările descarcă acum doar ce s-a schimbat, nu toată Stella. Prima actualizare după aceasta se mai descarcă integral." },
        ],
        more: [
          "Lista lungă de conectori pentru aplicații a dispărut din Conectori. Google, e-mailul și conexiunile pe care le adaugi singur rămân. Dacă vezi Reconectează Gmail, apasă o dată ca Gmail să funcționeze în continuare.",
          "Imaginile dintr-un chat pe care îl iei înapoi din cloud funcționează acum cu orice model.",
          "Aplicațiile făcute pe un alt computer al tău se deschid din cardul lor din chat și din filele restaurate.",
        ],
      },
      hu: {
        title: "Frissítések újraindítás nélkül",
        summary: "A legtöbb frissítés most már úgy települ, hogy a Stella nyitva marad, és csak azt tölti le, ami változott.",
        highlights: [
          { title: "Frissítések újraindítás nélkül", text: "A legtöbb frissítés most már úgy települ, hogy a Stella nyitva marad, az ablakod és a csevegésed pedig ott marad, ahol volt, Macen, Windowson és Linuxon. Az ez utáni első frissítés még egyszer újraindítja a Stellát." },
          { title: "Kisebb frissítési letöltések", text: "A frissítések most már csak azt töltik le, ami változott, nem az egész Stellát. Az ez utáni első frissítés még teljes egészében letöltődik." },
        ],
        more: [
          "Az alkalmazás-összekötők hosszú listája eltűnt az Összekötők közül. A Google, az e-mail és a saját magad által hozzáadott kapcsolatok maradnak. Ha a Gmail újrakapcsolása gombot látod, nyomd meg egyszer, hogy a Gmail továbbra is működjön.",
          "A felhőből visszavett csevegés képei most már minden modellel működnek.",
          "A másik számítógépeden készült alkalmazások megnyílnak a csevegésben lévő kártyájukról és a visszaállított lapokról.",
        ],
      },
      ar: {
        title: "تحديثات بلا إعادة تشغيل",
        summary: "أغلب التحديثات تُثبَّت الآن وStella تبقى مفتوحة، ولا تُنزِّل إلا ما تغيّر.",
        highlights: [
          { title: "تحديثات بلا إعادة تشغيل", text: "أغلب التحديثات تُثبَّت الآن وStella تبقى مفتوحة، وتبقى نافذتك ومحادثتك في مكانهما تمامًا، على Mac وWindows وLinux. أول تحديث بعد هذا سيعيد تشغيل Stella مرة واحدة بعد." },
          { title: "تنزيلات تحديث أصغر", text: "التحديثات تُنزِّل الآن ما تغيّر فقط بدل Stella كاملة. أول تحديث بعد هذا سيُنزَّل كاملًا بعد." },
        ],
        more: [
          "أُزيلت القائمة الطويلة لموصلات التطبيقات من الموصلات. يبقى Google والبريد والاتصالات التي تضيفها بنفسك. إذا رأيت إعادة ربط Gmail، فاضغط عليها مرة واحدة ليستمر Gmail في العمل.",
          "الصور في محادثة تستعيدها من السحابة تعمل الآن مع كل النماذج.",
          "التطبيقات التي صُنعت على جهاز آخر من أجهزتك تُفتح من بطاقتها في المحادثة ومن علامات التبويب المستعادة.",
        ],
      },
      hi: {
        title: "बिना रीस्टार्ट के अपडेट",
        summary: "ज़्यादातर अपडेट अब Stella खुली रहते हुए लग जाते हैं, और सिर्फ़ वही डाउनलोड करते हैं जो बदला है।",
        highlights: [
          { title: "बिना रीस्टार्ट के अपडेट", text: "ज़्यादातर अपडेट अब Stella खुली रहते हुए लग जाते हैं, और आपकी विंडो और चैट वहीं रहती हैं जहाँ थीं, Mac, Windows और Linux पर। इसके बाद का पहला अपडेट Stella को अभी भी एक बार रीस्टार्ट करेगा।" },
          { title: "छोटे अपडेट डाउनलोड", text: "अपडेट अब पूरी Stella के बजाय सिर्फ़ वही डाउनलोड करते हैं जो बदला है। इसके बाद का पहला अपडेट अभी भी पूरा डाउनलोड होगा।" },
        ],
        more: [
          "कनेक्टर से ऐप कनेक्टरों की लंबी सूची हटा दी गई है। Google, ईमेल और आपके खुद जोड़े गए कनेक्शन बने रहते हैं। अगर आपको Gmail फिर से जोड़ें दिखे, तो Gmail चलता रहे इसके लिए उसे एक बार दबाएँ।",
          "क्लाउड से वापस ली गई चैट की तस्वीरें अब हर मॉडल के साथ काम करती हैं।",
          "आपके किसी दूसरे कंप्यूटर पर बने ऐप चैट के कार्ड और वापस खोले गए टैब से खुलते हैं।",
        ],
      },
      id: {
        title: "Pembaruan tanpa memulai ulang",
        summary: "Sebagian besar pembaruan kini terpasang sementara Stella tetap terbuka, dan hanya mengunduh yang berubah.",
        highlights: [
          { title: "Pembaruan tanpa memulai ulang", text: "Sebagian besar pembaruan kini terpasang sementara Stella tetap terbuka, dan jendela serta chat kamu tetap di tempatnya, di Mac, Windows, dan Linux. Pembaruan pertama setelah ini masih memulai ulang Stella sekali." },
          { title: "Unduhan pembaruan lebih kecil", text: "Pembaruan kini hanya mengunduh yang berubah, bukan seluruh Stella. Pembaruan pertama setelah ini masih diunduh penuh." },
        ],
        more: [
          "Daftar panjang konektor aplikasi sudah dihapus dari Konektor. Google, email, dan koneksi yang kamu tambahkan sendiri tetap ada. Kalau kamu melihat Hubungkan ulang Gmail, tekan sekali agar Gmail tetap berfungsi.",
          "Gambar dalam chat yang kamu ambil kembali dari cloud kini berfungsi dengan semua model.",
          "Aplikasi yang dibuat di komputer kamu yang lain terbuka dari kartunya di chat dan dari tab yang dipulihkan.",
        ],
      },
      vi: {
        title: "Cập nhật không cần khởi động lại",
        summary: "Hầu hết bản cập nhật giờ được cài trong khi Stella vẫn mở, và chỉ tải phần đã thay đổi.",
        highlights: [
          { title: "Cập nhật không cần khởi động lại", text: "Hầu hết bản cập nhật giờ được cài trong khi Stella vẫn mở, cửa sổ và cuộc trò chuyện của bạn vẫn ở nguyên chỗ cũ, trên Mac, Windows và Linux. Bản cập nhật đầu tiên sau bản này vẫn khởi động lại Stella một lần." },
          { title: "Tải bản cập nhật nhỏ hơn", text: "Bản cập nhật giờ chỉ tải phần đã thay đổi thay vì toàn bộ Stella. Bản cập nhật đầu tiên sau bản này vẫn tải đầy đủ." },
        ],
        more: [
          "Danh sách dài các trình kết nối ứng dụng đã được bỏ khỏi Trình kết nối. Google, email và các kết nối bạn tự thêm vẫn giữ nguyên. Nếu thấy Kết nối lại Gmail, hãy bấm một lần để Gmail tiếp tục hoạt động.",
          "Hình ảnh trong cuộc trò chuyện bạn lấy lại từ đám mây giờ dùng được với mọi mô hình.",
          "Ứng dụng tạo trên một máy tính khác của bạn mở được từ thẻ trong cuộc trò chuyện và từ các tab được khôi phục.",
        ],
      },
      th: {
        title: "อัปเดตโดยไม่ต้องรีสตาร์ต",
        summary: "ตอนนี้การอัปเดตส่วนใหญ่ติดตั้งได้ขณะที่ Stella ยังเปิดอยู่ และดาวน์โหลดเฉพาะส่วนที่เปลี่ยน",
        highlights: [
          { title: "อัปเดตโดยไม่ต้องรีสตาร์ต", text: "ตอนนี้การอัปเดตส่วนใหญ่ติดตั้งได้ขณะที่ Stella ยังเปิดอยู่ หน้าต่างและแชตของคุณยังอยู่ที่เดิม ทั้งบน Mac, Windows และ Linux การอัปเดตครั้งแรกหลังจากครั้งนี้ยังจะรีสตาร์ต Stella หนึ่งครั้ง" },
          { title: "ดาวน์โหลดอัปเดตเล็กลง", text: "ตอนนี้การอัปเดตดาวน์โหลดเฉพาะส่วนที่เปลี่ยน แทนที่จะเป็น Stella ทั้งหมด การอัปเดตครั้งแรกหลังจากครั้งนี้ยังดาวน์โหลดเต็มอยู่" },
        ],
        more: [
          "รายการตัวเชื่อมต่อแอปยาว ๆ ถูกนำออกจากตัวเชื่อมต่อแล้ว Google อีเมล และการเชื่อมต่อที่คุณเพิ่มเองยังอยู่ ถ้าเห็นเชื่อมต่อ Gmail ใหม่ ให้กดหนึ่งครั้งเพื่อให้ Gmail ใช้งานได้ต่อ",
          "รูปภาพในแชตที่คุณดึงกลับมาจากคลาวด์ ตอนนี้ใช้ได้กับทุกโมเดล",
          "แอปที่สร้างบนคอมพิวเตอร์เครื่องอื่นของคุณ เปิดได้จากการ์ดในแชตและจากแท็บที่กู้คืน",
        ],
      },
      he: {
        title: "עדכונים בלי הפעלה מחדש",
        summary: "רוב העדכונים נכנסים עכשיו בזמן ש-Stella נשארת פתוחה, ומורידים רק את מה שהשתנה.",
        highlights: [
          { title: "עדכונים בלי הפעלה מחדש", text: "רוב העדכונים נכנסים עכשיו בזמן ש-Stella נשארת פתוחה, והחלון והצ'אט שלך נשארים בדיוק איפה שהיו, ב-Mac, ב-Windows וב-Linux. העדכון הראשון אחרי זה עדיין יפעיל את Stella מחדש פעם אחת." },
          { title: "הורדות עדכון קטנות יותר", text: "עדכונים מורידים עכשיו רק את מה שהשתנה, במקום את כל Stella. העדכון הראשון אחרי זה עדיין יורד במלואו." },
        ],
        more: [
          "הרשימה הארוכה של מחברי אפליקציות הוסרה ממחברים. Google, דוא\"ל והחיבורים שהוספת בעצמך נשארים. אם מופיע חיבור Gmail מחדש, יש ללחוץ עליו פעם אחת כדי ש-Gmail ימשיך לעבוד.",
          "תמונות בצ'אט שלקחת בחזרה מהענן עובדות עכשיו עם כל מודל.",
          "אפליקציות שנוצרו במחשב אחר שלך נפתחות מהכרטיס שלהן בצ'אט ומכרטיסיות ששוחזרו.",
        ],
      },
    },
  },  {
    date: "2026-12-12",
    release: 108,
    at: "2026-12-13T00:54:49.950Z",
    title: "3D games on Windows and Linux",
    summary: "3D games and scenes now run on your computer's own graphics chip on Windows and Linux too, not just on Mac.",
    tags: ["New", "Improvements"],
    highlights: [
      { title: "3D games on Mac, Windows and Linux", text: "3D games, scenes and existing 3D web pages now run right inside Stella on Windows and Linux too, drawn straight on your computer's graphics chip, just like on Mac." },
    ],
    more: [
      "Games play their sound effects and music on Windows and Linux too.",
      "More existing 3D web pages run as they are.",
    ],
    translations: {
      es: {
        title: "Juegos 3D en Windows y Linux",
        summary: "Los juegos y escenas 3D ahora funcionan con el chip gráfico de tu ordenador también en Windows y Linux, no solo en Mac.",
        highlights: [
          { title: "Juegos 3D en Mac, Windows y Linux", text: "Los juegos y escenas 3D, y las páginas web 3D que ya existen, ahora funcionan directamente dentro de Stella también en Windows y Linux, dibujados directamente con el chip gráfico de tu ordenador, igual que en Mac." },
        ],
        more: [
          "Los juegos reproducen sus efectos de sonido y su música también en Windows y Linux.",
          "Más páginas web 3D que ya existen funcionan tal cual.",
        ],
      },
      fr: {
        title: "Des jeux 3D sous Windows et Linux",
        summary: "Les jeux et scènes 3D tournent désormais sur la puce graphique de votre ordinateur sous Windows et Linux aussi, pas seulement sur Mac.",
        highlights: [
          { title: "Des jeux 3D sur Mac, Windows et Linux", text: "Les jeux et scènes 3D, ainsi que les pages web 3D existantes, tournent désormais directement dans Stella sous Windows et Linux aussi, dessinés directement par la puce graphique de votre ordinateur, comme sur Mac." },
        ],
        more: [
          "Les jeux jouent leurs effets sonores et leur musique sous Windows et Linux aussi.",
          "Davantage de pages web 3D existantes fonctionnent telles quelles.",
        ],
      },
      de: {
        title: "3D-Spiele unter Windows und Linux",
        summary: "3D-Spiele und -Szenen laufen jetzt auch unter Windows und Linux auf dem Grafikchip deines Computers, nicht nur auf dem Mac.",
        highlights: [
          { title: "3D-Spiele auf Mac, Windows und Linux", text: "3D-Spiele, -Szenen und bestehende 3D-Webseiten laufen jetzt auch unter Windows und Linux direkt in Stella, direkt vom Grafikchip deines Computers gezeichnet, genau wie auf dem Mac." },
        ],
        more: [
          "Spiele spielen ihre Soundeffekte und Musik jetzt auch unter Windows und Linux ab.",
          "Mehr bestehende 3D-Webseiten laufen unverändert.",
        ],
      },
      it: {
        title: "Giochi 3D su Windows e Linux",
        summary: "Giochi e scene 3D ora girano sul chip grafico del tuo computer anche su Windows e Linux, non solo su Mac.",
        highlights: [
          { title: "Giochi 3D su Mac, Windows e Linux", text: "Giochi e scene 3D, e anche le pagine web 3D esistenti, ora girano direttamente in Stella anche su Windows e Linux, disegnati direttamente dal chip grafico del tuo computer, proprio come su Mac." },
        ],
        more: [
          "I giochi riproducono effetti sonori e musica anche su Windows e Linux.",
          "Più pagine web 3D esistenti funzionano così come sono.",
        ],
      },
      pt: {
        title: "Jogos 3D no Windows e no Linux",
        summary: "Jogos e cenas 3D agora rodam no chip gráfico do seu computador também no Windows e no Linux, não só no Mac.",
        highlights: [
          { title: "Jogos 3D no Mac, Windows e Linux", text: "Jogos e cenas 3D, e também páginas web 3D que já existem, agora rodam direto dentro da Stella também no Windows e no Linux, desenhados direto pelo chip gráfico do seu computador, como no Mac." },
        ],
        more: [
          "Os jogos tocam seus efeitos sonoros e músicas também no Windows e no Linux.",
          "Mais páginas web 3D que já existem funcionam do jeito que estão.",
        ],
      },
      nl: {
        title: "3D-games op Windows en Linux",
        summary: "3D-games en -scènes draaien nu ook op Windows en Linux op de grafische chip van je computer, niet alleen op de Mac.",
        highlights: [
          { title: "3D-games op Mac, Windows en Linux", text: "3D-games, -scènes en bestaande 3D-webpagina's draaien nu ook op Windows en Linux gewoon in Stella, rechtstreeks getekend door de grafische chip van je computer, net als op de Mac." },
        ],
        more: [
          "Games spelen hun geluidseffecten en muziek nu ook af op Windows en Linux.",
          "Meer bestaande 3D-webpagina's werken ongewijzigd.",
        ],
      },
      ru: {
        title: "3D-игры в Windows и Linux",
        summary: "3D-игры и сцены теперь работают на графическом чипе вашего компьютера и в Windows и Linux, а не только на Mac.",
        highlights: [
          { title: "3D-игры на Mac, в Windows и Linux", text: "3D-игры, сцены и готовые 3D-страницы теперь работают прямо в Stella и в Windows и Linux — их сразу рисует графический чип вашего компьютера, как и на Mac." },
        ],
        more: [
          "Игры воспроизводят звуковые эффекты и музыку и в Windows и Linux.",
          "Больше готовых 3D-страниц работают без изменений.",
        ],
      },
      ja: {
        title: "Windows と Linux で動く 3D ゲーム",
        summary: "3D ゲームやシーンが、Mac だけでなく Windows と Linux でもパソコンのグラフィックスチップで動くようになりました。",
        highlights: [
          { title: "Mac、Windows、Linux で動く 3D ゲーム", text: "3D ゲームやシーン、既存の 3D ウェブページが、Windows と Linux でも Stella の中でそのまま動くようになりました。Mac と同じく、パソコンのグラフィックスチップで直接描きます。" },
        ],
        more: [
          "ゲームの効果音や音楽が Windows と Linux でも鳴るようになりました。",
          "より多くの既存の 3D ウェブページが手を加えずに動きます。",
        ],
      },
      "zh-Hans": {
        title: "在 Windows 和 Linux 上玩 3D 游戏",
        summary: "3D 游戏和场景现在在 Windows 和 Linux 上也由电脑自己的显卡芯片运行，不只是 Mac。",
        highlights: [
          { title: "在 Mac、Windows 和 Linux 上运行 3D 游戏", text: "3D 游戏、场景和现有的 3D 网页，现在在 Windows 和 Linux 上也能直接在 Stella 里运行，和 Mac 一样直接由电脑的显卡芯片绘制。" },
        ],
        more: [
          "游戏的音效和音乐在 Windows 和 Linux 上也能播放。",
          "更多现有的 3D 网页能原样运行。",
        ],
      },
      "zh-Hant": {
        title: "在 Windows 和 Linux 上玩 3D 遊戲",
        summary: "3D 遊戲和場景現在在 Windows 和 Linux 上也由電腦自己的顯示晶片執行，不只是 Mac。",
        highlights: [
          { title: "在 Mac、Windows 和 Linux 上執行 3D 遊戲", text: "3D 遊戲、場景和現有的 3D 網頁，現在在 Windows 和 Linux 上也能直接在 Stella 裡執行，和 Mac 一樣直接由電腦的顯示晶片繪製。" },
        ],
        more: [
          "遊戲的音效和音樂在 Windows 和 Linux 上也能播放。",
          "更多現有的 3D 網頁能原封不動地執行。",
        ],
      },
      ko: {
        title: "Windows와 Linux에서 즐기는 3D 게임",
        summary: "이제 3D 게임과 장면이 Mac뿐 아니라 Windows와 Linux에서도 컴퓨터의 그래픽 칩으로 실행됩니다.",
        highlights: [
          { title: "Mac, Windows, Linux에서 실행되는 3D 게임", text: "3D 게임과 장면, 기존 3D 웹 페이지가 이제 Windows와 Linux에서도 Stella 안에서 바로 실행됩니다. Mac처럼 컴퓨터의 그래픽 칩이 바로 그립니다." },
        ],
        more: [
          "게임의 효과음과 음악이 Windows와 Linux에서도 재생됩니다.",
          "더 많은 기존 3D 웹 페이지가 그대로 실행됩니다.",
        ],
      },
      pl: {
        title: "Gry 3D na Windowsie i Linuksie",
        summary: "Gry i sceny 3D działają teraz na układzie graficznym twojego komputera także na Windowsie i Linuksie, nie tylko na Macu.",
        highlights: [
          { title: "Gry 3D na Macu, Windowsie i Linuksie", text: "Gry i sceny 3D oraz istniejące strony 3D działają teraz prosto w Stelli także na Windowsie i Linuksie, rysowane bezpośrednio przez układ graficzny twojego komputera, tak jak na Macu." },
        ],
        more: [
          "Gry odtwarzają efekty dźwiękowe i muzykę także na Windowsie i Linuksie.",
          "Więcej istniejących stron 3D działa bez zmian.",
        ],
      },
      sv: {
        title: "3D-spel på Windows och Linux",
        summary: "3D-spel och -scener körs nu på datorns egen grafikkrets även på Windows och Linux, inte bara på Mac.",
        highlights: [
          { title: "3D-spel på Mac, Windows och Linux", text: "3D-spel, -scener och befintliga 3D-webbsidor körs nu direkt i Stella även på Windows och Linux, ritade direkt av datorns grafikkrets, precis som på Mac." },
        ],
        more: [
          "Spel spelar upp sina ljudeffekter och sin musik även på Windows och Linux.",
          "Fler befintliga 3D-webbsidor fungerar som de är.",
        ],
      },
      nb: {
        title: "3D-spill på Windows og Linux",
        summary: "3D-spill og -scener kjører nå på datamaskinens egen grafikkbrikke også på Windows og Linux, ikke bare på Mac.",
        highlights: [
          { title: "3D-spill på Mac, Windows og Linux", text: "3D-spill, -scener og eksisterende 3D-nettsider kjører nå rett i Stella også på Windows og Linux, tegnet direkte av datamaskinens grafikkbrikke, akkurat som på Mac." },
        ],
        more: [
          "Spill spiller av lydeffekter og musikk også på Windows og Linux.",
          "Flere eksisterende 3D-nettsider fungerer som de er.",
        ],
      },
      da: {
        title: "3D-spil på Windows og Linux",
        summary: "3D-spil og -scener kører nu på din computers egen grafikchip også på Windows og Linux, ikke kun på Mac.",
        highlights: [
          { title: "3D-spil på Mac, Windows og Linux", text: "3D-spil, -scener og eksisterende 3D-websider kører nu direkte i Stella også på Windows og Linux, tegnet direkte af din computers grafikchip, ligesom på Mac." },
        ],
        more: [
          "Spil afspiller deres lydeffekter og musik også på Windows og Linux.",
          "Flere eksisterende 3D-websider virker, som de er.",
        ],
      },
      fi: {
        title: "3D-pelit Windowsilla ja Linuxilla",
        summary: "3D-pelit ja -kohtaukset toimivat nyt tietokoneesi omalla grafiikkapiirillä myös Windowsilla ja Linuxilla, eivät vain Macilla.",
        highlights: [
          { title: "3D-pelit Macilla, Windowsilla ja Linuxilla", text: "3D-pelit, -kohtaukset ja valmiit 3D-verkkosivut toimivat nyt suoraan Stellassa myös Windowsilla ja Linuxilla, ja tietokoneesi grafiikkapiiri piirtää ne suoraan, aivan kuten Macilla." },
        ],
        more: [
          "Pelien äänitehosteet ja musiikki soivat nyt myös Windowsilla ja Linuxilla.",
          "Yhä useampi valmis 3D-verkkosivu toimii sellaisenaan.",
        ],
      },
      cs: {
        title: "3D hry na Windows a Linuxu",
        summary: "3D hry a scény teď běží na grafickém čipu vašeho počítače i na Windows a Linuxu, ne jen na Macu.",
        highlights: [
          { title: "3D hry na Macu, Windows a Linuxu", text: "3D hry, scény i existující 3D webové stránky teď běží přímo ve Stelle i na Windows a Linuxu, kreslené přímo grafickým čipem vašeho počítače, stejně jako na Macu." },
        ],
        more: [
          "Hry přehrávají zvukové efekty a hudbu i na Windows a Linuxu.",
          "Více existujících 3D webových stránek funguje beze změn.",
        ],
      },
      el: {
        title: "Παιχνίδια 3D σε Windows και Linux",
        summary: "Τα παιχνίδια και οι σκηνές 3D τρέχουν πλέον στο τσιπ γραφικών του υπολογιστή σας και σε Windows και Linux, όχι μόνο σε Mac.",
        highlights: [
          { title: "Παιχνίδια 3D σε Mac, Windows και Linux", text: "Τα παιχνίδια και οι σκηνές 3D, καθώς και οι υπάρχουσες ιστοσελίδες 3D, τρέχουν πλέον κατευθείαν μέσα στη Stella και σε Windows και Linux, σχεδιασμένα απευθείας από το τσιπ γραφικών του υπολογιστή σας, όπως και σε Mac." },
        ],
        more: [
          "Τα παιχνίδια παίζουν τα ηχητικά εφέ και τη μουσική τους και σε Windows και Linux.",
          "Περισσότερες υπάρχουσες ιστοσελίδες 3D τρέχουν όπως είναι.",
        ],
      },
      tr: {
        title: "Windows ve Linux'ta 3D oyunlar",
        summary: "3D oyunlar ve sahneler artık yalnızca Mac'te değil, Windows ve Linux'ta da bilgisayarınızın kendi grafik çipinde çalışıyor.",
        highlights: [
          { title: "Mac, Windows ve Linux'ta 3D oyunlar", text: "3D oyunlar, sahneler ve mevcut 3D web sayfaları artık Windows ve Linux'ta da doğrudan Stella'da çalışıyor; tıpkı Mac'teki gibi doğrudan bilgisayarınızın grafik çipi tarafından çiziliyor." },
        ],
        more: [
          "Oyunlar ses efektlerini ve müziklerini Windows ve Linux'ta da çalıyor.",
          "Daha fazla mevcut 3D web sayfası olduğu gibi çalışıyor.",
        ],
      },
      ro: {
        title: "Jocuri 3D pe Windows și Linux",
        summary: "Jocurile și scenele 3D rulează acum pe cipul grafic al computerului tău și pe Windows și Linux, nu doar pe Mac.",
        highlights: [
          { title: "Jocuri 3D pe Mac, Windows și Linux", text: "Jocurile și scenele 3D, precum și paginile web 3D existente, rulează acum direct în Stella și pe Windows și Linux, desenate direct de cipul grafic al computerului tău, la fel ca pe Mac." },
        ],
        more: [
          "Jocurile își redau efectele sonore și muzica și pe Windows și Linux.",
          "Mai multe pagini web 3D existente merg așa cum sunt.",
        ],
      },
      hu: {
        title: "3D-s játékok Windowson és Linuxon",
        summary: "A 3D-s játékok és jelenetek mostantól Windowson és Linuxon is a számítógéped grafikus chipjén futnak, nem csak Macen.",
        highlights: [
          { title: "3D-s játékok Macen, Windowson és Linuxon", text: "A 3D-s játékok, jelenetek és a meglévő 3D-s weboldalak mostantól Windowson és Linuxon is közvetlenül Stellában futnak, és a számítógéped grafikus chipje rajzolja őket közvetlenül, akárcsak Macen." },
        ],
        more: [
          "A játékok hangeffektjei és zenéje Windowson és Linuxon is szól.",
          "Több meglévő 3D-s weboldal fut változatlanul.",
        ],
      },
      ar: {
        title: "ألعاب ثلاثية الأبعاد على Windows وLinux",
        summary: "صارت الألعاب والمشاهد ثلاثية الأبعاد تعمل على شريحة الرسوميات في حاسوبك على Windows وLinux أيضًا، لا على Mac فقط.",
        highlights: [
          { title: "ألعاب ثلاثية الأبعاد على Mac وWindows وLinux", text: "صارت الألعاب والمشاهد ثلاثية الأبعاد وصفحات الويب ثلاثية الأبعاد الموجودة تعمل داخل Stella مباشرة على Windows وLinux أيضًا، وتُرسم مباشرة بشريحة الرسوميات في حاسوبك، تمامًا كما على Mac." },
        ],
        more: [
          "تشغّل الألعاب مؤثراتها الصوتية وموسيقاها على Windows وLinux أيضًا.",
          "صار عدد أكبر من صفحات الويب ثلاثية الأبعاد الموجودة يعمل كما هو.",
        ],
      },
      hi: {
        title: "Windows और Linux पर 3D गेम",
        summary: "3D गेम और सीन अब सिर्फ़ Mac पर नहीं, Windows और Linux पर भी आपके कंप्यूटर की अपनी ग्राफ़िक्स चिप पर चलते हैं।",
        highlights: [
          { title: "Mac, Windows और Linux पर 3D गेम", text: "3D गेम, सीन और पहले से बने 3D वेब पेज अब Windows और Linux पर भी सीधे Stella में चलते हैं, और Mac की तरह सीधे आपके कंप्यूटर की ग्राफ़िक्स चिप पर बनते हैं।" },
        ],
        more: [
          "गेम के साउंड इफ़ेक्ट और संगीत अब Windows और Linux पर भी बजते हैं।",
          "पहले से बने और ज़्यादा 3D वेब पेज जैसे हैं वैसे ही चलते हैं।",
        ],
      },
      id: {
        title: "Game 3D di Windows dan Linux",
        summary: "Game dan adegan 3D kini berjalan di chip grafis komputer Anda sendiri juga di Windows dan Linux, bukan hanya di Mac.",
        highlights: [
          { title: "Game 3D di Mac, Windows, dan Linux", text: "Game dan adegan 3D, juga halaman web 3D yang sudah ada, kini berjalan langsung di dalam Stella juga di Windows dan Linux, digambar langsung oleh chip grafis komputer Anda, sama seperti di Mac." },
        ],
        more: [
          "Game memutar efek suara dan musiknya juga di Windows dan Linux.",
          "Lebih banyak halaman web 3D yang sudah ada berjalan apa adanya.",
        ],
      },
      vi: {
        title: "Game 3D trên Windows và Linux",
        summary: "Game và cảnh 3D giờ chạy bằng chip đồ họa của chính máy tính bạn trên cả Windows và Linux, không chỉ trên Mac.",
        highlights: [
          { title: "Game 3D trên Mac, Windows và Linux", text: "Game, cảnh 3D và cả những trang web 3D có sẵn giờ chạy ngay trong Stella trên cả Windows và Linux, được vẽ thẳng bằng chip đồ họa của máy tính bạn, giống như trên Mac." },
        ],
        more: [
          "Game phát hiệu ứng âm thanh và nhạc trên cả Windows và Linux.",
          "Nhiều trang web 3D có sẵn hơn chạy nguyên trạng.",
        ],
      },
      th: {
        title: "เกม 3D บน Windows และ Linux",
        summary: "ตอนนี้เกมและฉาก 3D รันบนชิปกราฟิกของคอมพิวเตอร์คุณเองบน Windows และ Linux ด้วย ไม่ใช่แค่บน Mac",
        highlights: [
          { title: "เกม 3D บน Mac, Windows และ Linux", text: "ตอนนี้เกม ฉาก 3D และหน้าเว็บ 3D ที่มีอยู่แล้วรันใน Stella ได้เลยบน Windows และ Linux ด้วย โดยชิปกราฟิกของคอมพิวเตอร์คุณวาดโดยตรง เหมือนบน Mac" },
        ],
        more: [
          "เกมเล่นเสียงเอฟเฟกต์และเพลงบน Windows และ Linux ได้ด้วย",
          "หน้าเว็บ 3D ที่มีอยู่แล้วรันได้ตามเดิมมากขึ้น",
        ],
      },
      he: {
        title: "משחקי תלת-ממד ב-Windows וב-Linux",
        summary: "משחקים וסצנות בתלת-ממד רצים עכשיו על השבב הגרפי של המחשב שלך גם ב-Windows וב-Linux, לא רק ב-Mac.",
        highlights: [
          { title: "משחקי תלת-ממד ב-Mac, ב-Windows וב-Linux", text: "משחקים וסצנות בתלת-ממד, וגם דפי אינטרנט קיימים בתלת-ממד, רצים עכשיו ישר בתוך Stella גם ב-Windows וב-Linux, ומצוירים ישירות בשבב הגרפי של המחשב שלך, בדיוק כמו ב-Mac." },
        ],
        more: [
          "משחקים משמיעים את האפקטים הקוליים והמוזיקה שלהם גם ב-Windows וב-Linux.",
          "יותר דפי אינטרנט קיימים בתלת-ממד רצים כמו שהם.",
        ],
      },
    },
  },
  {
    date: "2026-12-12",
    release: 107,
    at: "2026-12-12T22:36:57.017Z",
    title: "Fast mode for Claude and ChatGPT, and 3D games in Stella",
    summary: "Turn on Fast mode for Claude or ChatGPT, for Stella and each agent on its own, and 3D games and scenes now run right inside Stella.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Fast mode for Claude and ChatGPT", text: "Turn on Fast mode for Stella and for each agent on its own, where you pick its model, with Claude or ChatGPT. On ChatGPT it uses more of your ChatGPT allowance. On Claude it's billed as extra usage on paid Claude credits, not your subscription, so Stella asks you to confirm the first time. The Use Claude Code instead switch is gone." },
      { title: "3D games and scenes in Stella", text: "Ask Stella for a 3D game or scene and it runs right inside Stella, with no browser. On Mac it's drawn straight on your graphics chip, so even existing 3D web pages run as they are. Bigger games can be saved as one file in your Drive and played in Stella on your computer." },
    ],
    more: [
      "Live dictation: your words appear in the message box as you speak, and new or corrected words fade in.",
      "Stella can make, edit, animate and render 3D in Blender, and sets up Baku, a Blender that runs in the background, when a task needs it.",
      "HTML Views open faster.",
      "Updates are more reliable on Windows, and once one of your computers has merged your own changes into an update, your other computers can use that merge without waiting for it to restart.",
      "Dictated text stays visible while your sent message grows to fit everything you said.",
    ],
    translations: {
      es: {
        title: "Modo rápido para Claude y ChatGPT, y juegos 3D en Stella",
        summary: "Activa el modo rápido de Claude o ChatGPT para Stella y para cada agente por separado, y los juegos y escenas 3D ahora funcionan dentro de Stella.",
        highlights: [
          { title: "Modo rápido para Claude y ChatGPT", text: "Activa «Modo rápido» para Stella y para cada agente por separado, donde eliges su modelo, con Claude o ChatGPT. En ChatGPT gasta más de tu cuota de ChatGPT. En Claude se cobra como uso extra con créditos de pago de Claude, no con tu suscripción, así que Stella te pide confirmarlo la primera vez. El interruptor «Usar Claude Code en su lugar» ya no está." },
          { title: "Juegos y escenas 3D en Stella", text: "Pídele a Stella un juego o una escena 3D y funciona directamente dentro de Stella, sin navegador. En Mac se dibuja directamente con el chip gráfico, así que incluso las páginas web 3D que ya existen funcionan tal cual. Los juegos más grandes pueden guardarse como un solo archivo en tu Drive y jugarse en Stella en tu ordenador." },
        ],
        more: [
          "Dictado en vivo: tus palabras aparecen en el cuadro de mensaje mientras hablas, y las palabras nuevas o corregidas aparecen con un fundido.",
          "Stella puede crear, editar, animar y renderizar 3D en Blender, y prepara Baku, un Blender que funciona en segundo plano, cuando una tarea lo necesita.",
          "Las Vistas HTML se abren más rápido.",
          "Las actualizaciones son más fiables en Windows, y cuando uno de tus ordenadores ya ha combinado tus propios cambios con una actualización, los demás pueden usar esa combinación sin esperar a que se reinicie.",
          "El texto dictado sigue visible mientras tu mensaje enviado crece para mostrar todo lo que dijiste.",
        ],
      },
      fr: {
        title: "Mode rapide pour Claude et ChatGPT, et des jeux 3D dans Stella",
        summary: "Activez le mode rapide de Claude ou ChatGPT pour Stella et pour chaque agent séparément, et les jeux et scènes 3D tournent désormais directement dans Stella.",
        highlights: [
          { title: "Mode rapide pour Claude et ChatGPT", text: "Activez « Mode rapide » pour Stella et pour chaque agent séparément, là où vous choisissez son modèle, avec Claude ou ChatGPT. Avec ChatGPT, il consomme davantage de votre quota ChatGPT. Avec Claude, il est facturé en usage supplémentaire sur des crédits Claude payants, pas sur votre abonnement, donc Stella vous demande de confirmer la première fois. Le bouton « Utiliser Claude Code à la place » a disparu." },
          { title: "Des jeux et scènes 3D dans Stella", text: "Demandez à Stella un jeu ou une scène 3D, et il tourne directement dans Stella, sans navigateur. Sur Mac, tout est dessiné directement par la puce graphique, si bien que même des pages web 3D existantes fonctionnent telles quelles. Les jeux plus gros peuvent être enregistrés en un seul fichier dans votre Drive et se jouer dans Stella sur votre ordinateur." },
        ],
        more: [
          "Dictée en direct : vos mots s'affichent dans la zone de message pendant que vous parlez, et les mots nouveaux ou corrigés apparaissent en fondu.",
          "Stella peut créer, modifier, animer et faire le rendu de 3D dans Blender, et installe Baku, un Blender qui tourne en arrière-plan, quand une tâche en a besoin.",
          "Les Vues HTML s'ouvrent plus vite.",
          "Les mises à jour sont plus fiables sous Windows, et quand l'un de vos ordinateurs a déjà fusionné vos propres modifications avec une mise à jour, vos autres ordinateurs peuvent utiliser cette fusion sans attendre qu'il redémarre.",
          "Le texte dicté reste visible pendant que votre message envoyé s'agrandit pour contenir tout ce que vous avez dit.",
        ],
      },
      de: {
        title: "Schnellmodus für Claude und ChatGPT, und 3D-Spiele in Stella",
        summary: "Schalte den Schnellmodus für Claude oder ChatGPT ein, für Stella und jeden Agenten einzeln, und 3D-Spiele und -Szenen laufen jetzt direkt in Stella.",
        highlights: [
          { title: "Schnellmodus für Claude und ChatGPT", text: "Schalte „Schnellmodus“ für Stella und für jeden Agenten einzeln ein, dort, wo du sein Modell wählst, mit Claude oder ChatGPT. Bei ChatGPT verbraucht er mehr von deinem ChatGPT-Kontingent. Bei Claude wird er als zusätzliche Nutzung über bezahlte Claude-Guthaben abgerechnet, nicht über dein Abo, deshalb fragt Stella beim ersten Mal nach. Der Schalter „Stattdessen Claude Code verwenden“ ist weg." },
          { title: "3D-Spiele und -Szenen in Stella", text: "Bitte Stella um ein 3D-Spiel oder eine 3D-Szene, und es läuft direkt in Stella, ohne Browser. Auf dem Mac zeichnet der Grafikchip alles direkt, sodass sogar bestehende 3D-Webseiten unverändert laufen. Größere Spiele lassen sich als eine einzige Datei in deinem Drive speichern und in Stella auf deinem Computer spielen." },
        ],
        more: [
          "Live-Diktat: Deine Worte erscheinen beim Sprechen im Eingabefeld, und neue oder korrigierte Wörter werden sanft eingeblendet.",
          "Stella kann in Blender 3D erstellen, bearbeiten, animieren und rendern und richtet bei Bedarf Baku ein, ein Blender, das im Hintergrund läuft.",
          "HTML-Ansichten öffnen sich schneller.",
          "Updates sind unter Windows zuverlässiger, und wenn einer deiner Computer deine eigenen Änderungen schon in ein Update eingearbeitet hat, können deine anderen Computer das gleich nutzen, ohne auf seinen Neustart zu warten.",
          "Diktierter Text bleibt sichtbar, während deine gesendete Nachricht wächst, bis alles Gesagte hineinpasst.",
        ],
      },
      it: {
        title: "Modalità rapida per Claude e ChatGPT, e giochi 3D in Stella",
        summary: "Attiva la modalità rapida di Claude o ChatGPT per Stella e per ogni agente separatamente, e giochi e scene 3D ora girano direttamente in Stella.",
        highlights: [
          { title: "Modalità rapida per Claude e ChatGPT", text: "Attiva «Modalità rapida» per Stella e per ogni agente separatamente, dove scegli il suo modello, con Claude o ChatGPT. Con ChatGPT consuma di più della tua quota ChatGPT. Con Claude viene addebitata come utilizzo extra su crediti Claude a pagamento, non sul tuo abbonamento, quindi Stella ti chiede conferma la prima volta. L'interruttore «Usa invece Claude Code» non c'è più." },
          { title: "Giochi e scene 3D in Stella", text: "Chiedi a Stella un gioco o una scena 3D e gira direttamente in Stella, senza browser. Su Mac tutto viene disegnato direttamente dal chip grafico, così anche le pagine web 3D esistenti funzionano così come sono. I giochi più grandi si possono salvare come un unico file nel tuo Drive e giocare in Stella sul tuo computer." },
        ],
        more: [
          "Dettatura dal vivo: le tue parole compaiono nella casella del messaggio mentre parli, e le parole nuove o corrette appaiono in dissolvenza.",
          "Stella può creare, modificare, animare e renderizzare il 3D in Blender, e quando un'attività lo richiede configura Baku, un Blender che lavora in background.",
          "Le Viste HTML si aprono più velocemente.",
          "Gli aggiornamenti sono più affidabili su Windows, e quando uno dei tuoi computer ha già unito le tue modifiche a un aggiornamento, gli altri possono usare subito quell'unione senza aspettare che si riavvii.",
          "Il testo dettato resta visibile mentre il messaggio inviato si allarga per contenere tutto quello che hai detto.",
        ],
      },
      pt: {
        title: "Modo rápido para Claude e ChatGPT, e jogos 3D na Stella",
        summary: "Ative o modo rápido do Claude ou do ChatGPT para a Stella e para cada agente separadamente, e jogos e cenas 3D agora rodam direto na Stella.",
        highlights: [
          { title: "Modo rápido para Claude e ChatGPT", text: "Ative «Modo rápido» para a Stella e para cada agente separadamente, onde você escolhe o modelo dele, com Claude ou ChatGPT. No ChatGPT, ele usa mais da sua cota do ChatGPT. No Claude, ele é cobrado como uso extra em créditos pagos do Claude, não na sua assinatura, então a Stella pede sua confirmação na primeira vez. O botão «Usar o Claude Code em vez disso» saiu." },
          { title: "Jogos e cenas 3D na Stella", text: "Peça à Stella um jogo ou uma cena 3D e ele roda direto dentro da Stella, sem navegador. No Mac, tudo é desenhado direto pelo chip gráfico, então até páginas web 3D que já existem funcionam do jeito que estão. Jogos maiores podem ser salvos como um único arquivo no seu Drive e jogados na Stella no seu computador." },
        ],
        more: [
          "Ditado ao vivo: suas palavras aparecem na caixa de mensagem enquanto você fala, e palavras novas ou corrigidas surgem suavemente.",
          "A Stella pode criar, editar, animar e renderizar 3D no Blender, e configura o Baku, um Blender que roda em segundo plano, quando uma tarefa precisa.",
          "Visualizações HTML abrem mais rápido.",
          "As atualizações estão mais confiáveis no Windows, e quando um dos seus computadores já juntou as suas próprias mudanças a uma atualização, os outros podem usar essa junção sem esperar ele reiniciar.",
          "O texto ditado continua visível enquanto a mensagem enviada cresce para caber tudo o que você disse.",
        ],
      },
      nl: {
        title: "Snelle modus voor Claude en ChatGPT, en 3D-games in Stella",
        summary: "Zet de snelle modus voor Claude of ChatGPT aan, voor Stella en elke agent apart, en 3D-games en -scènes draaien nu gewoon in Stella.",
        highlights: [
          { title: "Snelle modus voor Claude en ChatGPT", text: "Zet 'Snelle modus' aan voor Stella en voor elke agent apart, waar je het model kiest, met Claude of ChatGPT. Bij ChatGPT gebruikt het meer van je ChatGPT-tegoed. Bij Claude wordt het als extra gebruik afgerekend met betaalde Claude-credits, niet met je abonnement, dus Stella vraagt de eerste keer om bevestiging. De schakelaar 'In plaats daarvan Claude Code gebruiken' is weg." },
          { title: "3D-games en -scènes in Stella", text: "Vraag Stella om een 3D-game of -scène en die draait gewoon in Stella, zonder browser. Op de Mac tekent de grafische chip alles rechtstreeks, zodat zelfs bestaande 3D-webpagina's ongewijzigd werken. Grotere games kun je als één bestand in je Drive bewaren en in Stella op je computer spelen." },
        ],
        more: [
          "Live dicteren: je woorden verschijnen in het berichtvak terwijl je praat, en nieuwe of verbeterde woorden komen zacht in beeld.",
          "Stella kan 3D maken, bewerken, animeren en renderen in Blender, en zet Baku op, een Blender die op de achtergrond draait, als een taak dat nodig heeft.",
          "HTML-Weergaven openen sneller.",
          "Updates zijn betrouwbaarder op Windows, en als een van je computers je eigen wijzigingen al in een update heeft samengevoegd, kunnen je andere computers die samenvoeging meteen gebruiken zonder te wachten tot hij opnieuw opstart.",
          "Gedicteerde tekst blijft zichtbaar terwijl je verstuurde bericht groeit tot alles erin past wat je zei.",
        ],
      },
      ru: {
        title: "Быстрый режим для Claude и ChatGPT и 3D-игры в Stella",
        summary: "Включайте быстрый режим Claude или ChatGPT отдельно для Stella и для каждого агента, а 3D-игры и сцены теперь работают прямо в Stella.",
        highlights: [
          { title: "Быстрый режим для Claude и ChatGPT", text: "Включайте «Быстрый режим» отдельно для Stella и для каждого агента — там, где выбираете его модель, — с Claude или ChatGPT. В ChatGPT он расходует больше вашего лимита ChatGPT. В Claude он оплачивается как дополнительное использование с платных кредитов Claude, а не из подписки, поэтому в первый раз Stella просит подтверждение. Переключателя «Использовать вместо этого Claude Code» больше нет." },
          { title: "3D-игры и сцены в Stella", text: "Попросите Stella сделать 3D-игру или сцену, и она запустится прямо в Stella, без браузера. На Mac всё рисует сразу графический чип, поэтому даже готовые 3D-страницы работают без изменений. Большие игры можно сохранить одним файлом в вашем Drive и играть в них в Stella на компьютере." },
        ],
        more: [
          "Диктовка в реальном времени: слова появляются в поле сообщения, пока вы говорите, а новые или исправленные слова плавно проявляются.",
          "Stella умеет создавать, редактировать, анимировать и рендерить 3D в Blender и, когда задаче это нужно, сама настраивает Baku — Blender, который работает в фоне.",
          "HTML-Представления открываются быстрее.",
          "Обновления стали надёжнее в Windows, а если один из ваших компьютеров уже объединил ваши собственные изменения с обновлением, остальные могут сразу использовать это объединение, не дожидаясь его перезапуска.",
          "Надиктованный текст остаётся видимым, пока отправленное сообщение растёт, чтобы вместить всё сказанное.",
        ],
      },
      ja: {
        title: "Claude と ChatGPT の高速モード、Stella で動く 3D ゲーム",
        summary: "Stella とエージェントごとに Claude や ChatGPT の高速モードをオンにできます。3D ゲームやシーンも Stella の中でそのまま動きます。",
        highlights: [
          { title: "Claude と ChatGPT の高速モード", text: "Stella とエージェントごとに、モデルを選ぶ場所で Claude や ChatGPT の「高速モード」をオンにできます。ChatGPT では ChatGPT の利用枠を多めに使います。Claude ではサブスクリプションではなく有料の Claude クレジットで追加利用として請求されるため、最初にオンにするときに Stella が確認します。「代わりに Claude Code を使う」スイッチはなくなりました。" },
          { title: "Stella で動く 3D ゲームとシーン", text: "Stella に 3D ゲームやシーンを頼むと、ブラウザなしで Stella の中でそのまま動きます。Mac ではグラフィックスチップで直接描くので、既存の 3D ウェブページも手を加えずに動きます。大きなゲームは Drive に 1 つのファイルとして保存し、パソコンの Stella で遊べます。" },
        ],
        more: [
          "ライブ音声入力：話すそばから言葉がメッセージ入力欄に表示され、新しい言葉や直された言葉はふわっと現れます。",
          "Stella は Blender で 3D の作成、編集、アニメーション、レンダリングができ、必要なときはバックグラウンドで動く Blender の Baku をセットアップします。",
          "HTML ビューの表示が速くなりました。",
          "Windows でのアップデートがより確実になりました。あなたの変更をアップデートに統合し終えたパソコンがあれば、そのパソコンの再起動を待たずに、ほかのパソコンでもその統合を使えます。",
          "送信したメッセージが話した内容に合わせて広がる間も、音声入力したテキストが見えたままになります。",
        ],
      },
      "zh-Hans": {
        title: "Claude 和 ChatGPT 的快速模式，以及在 Stella 里玩 3D 游戏",
        summary: "可以为 Stella 和每个智能体分别开启 Claude 或 ChatGPT 的快速模式；3D 游戏和场景现在也能直接在 Stella 里运行。",
        highlights: [
          { title: "Claude 和 ChatGPT 的快速模式", text: "在选择模型的地方，可以为 Stella 和每个智能体分别开启 Claude 或 ChatGPT 的“快速模式”。在 ChatGPT 上，它会多用你的 ChatGPT 额度。在 Claude 上，它按额外用量从付费的 Claude 额度中计费，而不是用你的订阅，所以第一次开启时 Stella 会请你确认。“改用 Claude Code”开关已经移除。" },
          { title: "在 Stella 里运行 3D 游戏和场景", text: "让 Stella 做一个 3D 游戏或场景，它会直接在 Stella 里运行，不用浏览器。在 Mac 上直接由显卡芯片绘制，连现有的 3D 网页也能原样运行。更大的游戏可以作为一个文件存进你的 Drive，在电脑上的 Stella 里玩。" },
        ],
        more: [
          "实时听写：你一边说，文字一边出现在消息输入框里，新出现或改过的字会淡入显示。",
          "Stella 可以在 Blender 里制作、编辑、动画和渲染 3D，需要时会配置 Baku，一个在后台运行的 Blender。",
          "HTML 视图打开得更快。",
          "Windows 上的更新更可靠；当你的一台电脑已经把你自己的修改合并进更新，其他电脑无需等它重启就能直接用上这次合并。",
          "已发送的消息变大以容纳你说的全部内容时，听写的文字会一直可见。",
        ],
      },
      "zh-Hant": {
        title: "Claude 和 ChatGPT 的快速模式，以及在 Stella 裡玩 3D 遊戲",
        summary: "可以為 Stella 和每個代理分別開啟 Claude 或 ChatGPT 的快速模式；3D 遊戲和場景現在也能直接在 Stella 裡執行。",
        highlights: [
          { title: "Claude 和 ChatGPT 的快速模式", text: "在選擇模型的地方，可以為 Stella 和每個代理分別開啟 Claude 或 ChatGPT 的「快速模式」。在 ChatGPT 上，它會多用你的 ChatGPT 額度。在 Claude 上，它以額外用量從付費的 Claude 點數計費，而不是用你的訂閱，所以第一次開啟時 Stella 會請你確認。「改用 Claude Code」開關已經移除。" },
          { title: "在 Stella 裡執行 3D 遊戲和場景", text: "請 Stella 做一個 3D 遊戲或場景，它會直接在 Stella 裡執行，不需要瀏覽器。在 Mac 上直接由顯示晶片繪製，連現有的 3D 網頁也能原封不動地執行。更大的遊戲可以存成一個檔案放進你的 Drive，在電腦上的 Stella 裡玩。" },
        ],
        more: [
          "即時聽寫：你一邊說，文字一邊出現在訊息輸入框裡，新出現或改過的字會淡入顯示。",
          "Stella 可以在 Blender 裡製作、編輯、製作動畫和算圖 3D，需要時會設定 Baku，一個在背景執行的 Blender。",
          "HTML 檢視開啟得更快。",
          "Windows 上的更新更可靠；當你的一台電腦已經把你自己的修改合併進更新，其他電腦不必等它重新啟動就能直接使用這次合併。",
          "已傳送的訊息變大以容納你說的全部內容時，聽寫的文字會一直顯示。",
        ],
      },
      ko: {
        title: "Claude와 ChatGPT의 고속 모드, Stella에서 즐기는 3D 게임",
        summary: "Stella와 에이전트마다 따로 Claude나 ChatGPT의 고속 모드를 켤 수 있고, 이제 3D 게임과 장면도 Stella 안에서 바로 실행됩니다.",
        highlights: [
          { title: "Claude와 ChatGPT의 고속 모드", text: "모델을 고르는 곳에서 Stella와 에이전트마다 따로 Claude나 ChatGPT의 '고속 모드'를 켤 수 있습니다. ChatGPT에서는 ChatGPT 사용 한도를 더 씁니다. Claude에서는 구독이 아니라 유료 Claude 크레딧으로 추가 사용량이 청구되므로, 처음 켤 때 Stella가 확인을 받습니다. '대신 Claude Code 사용' 스위치는 사라졌습니다." },
          { title: "Stella에서 실행되는 3D 게임과 장면", text: "Stella에게 3D 게임이나 장면을 부탁하면 브라우저 없이 Stella 안에서 바로 실행됩니다. Mac에서는 그래픽 칩이 바로 그려서 기존 3D 웹 페이지도 그대로 실행됩니다. 더 큰 게임은 Drive에 파일 하나로 저장해 컴퓨터의 Stella에서 플레이할 수 있습니다." },
        ],
        more: [
          "실시간 받아쓰기: 말하는 동안 단어가 메시지 입력창에 나타나고, 새로 나오거나 고쳐진 단어는 부드럽게 나타납니다.",
          "Stella가 Blender에서 3D를 만들고, 편집하고, 애니메이션하고, 렌더링할 수 있으며, 작업에 필요하면 백그라운드에서 실행되는 Blender인 Baku를 설정합니다.",
          "HTML 뷰가 더 빨리 열립니다.",
          "Windows에서 업데이트가 더 안정적이며, 컴퓨터 한 대가 내 변경 사항을 업데이트에 합쳐 두었다면 다른 컴퓨터는 그 컴퓨터가 다시 시작하기를 기다리지 않고 그 결과를 쓸 수 있습니다.",
          "보낸 메시지가 말한 내용을 모두 담도록 커지는 동안에도 받아쓴 텍스트가 계속 보입니다.",
        ],
      },
      pl: {
        title: "Tryb szybki dla Claude i ChatGPT oraz gry 3D w Stelli",
        summary: "Włączaj tryb szybki Claude lub ChatGPT osobno dla Stelli i każdego agenta, a gry i sceny 3D działają teraz prosto w Stelli.",
        highlights: [
          { title: "Tryb szybki dla Claude i ChatGPT", text: "Włącz „Tryb szybki” osobno dla Stelli i każdego agenta, tam gdzie wybierasz jego model, z Claude lub ChatGPT. W ChatGPT zużywa więcej twojego limitu ChatGPT. W Claude jest rozliczany jako dodatkowe użycie z płatnych kredytów Claude, a nie z subskrypcji, więc za pierwszym razem Stella prosi o potwierdzenie. Przełącznika „Użyj zamiast tego Claude Code” już nie ma." },
          { title: "Gry i sceny 3D w Stelli", text: "Poproś Stellę o grę lub scenę 3D, a uruchomi się prosto w Stelli, bez przeglądarki. Na Macu wszystko rysuje bezpośrednio układ graficzny, więc nawet istniejące strony 3D działają bez zmian. Większe gry można zapisać jako jeden plik na twoim Drive i grać w nie w Stelli na komputerze." },
        ],
        more: [
          "Dyktowanie na żywo: słowa pojawiają się w polu wiadomości, gdy mówisz, a nowe lub poprawione słowa płynnie się wyłaniają.",
          "Stella potrafi tworzyć, edytować, animować i renderować 3D w Blenderze, a gdy zadanie tego wymaga, konfiguruje Baku, czyli Blendera działającego w tle.",
          "Widoki HTML otwierają się szybciej.",
          "Aktualizacje są pewniejsze na Windows, a gdy jeden z twoich komputerów już połączył twoje własne zmiany z aktualizacją, pozostałe mogą od razu użyć tego połączenia, bez czekania na jego ponowne uruchomienie.",
          "Podyktowany tekst pozostaje widoczny, gdy wysłana wiadomość rośnie, by zmieścić wszystko, co powiedziałeś.",
        ],
      },
      sv: {
        title: "Snabbläge för Claude och ChatGPT, och 3D-spel i Stella",
        summary: "Slå på snabbläge för Claude eller ChatGPT, för Stella och varje agent för sig, och 3D-spel och -scener körs nu direkt i Stella.",
        highlights: [
          { title: "Snabbläge för Claude och ChatGPT", text: "Slå på ”Snabbläge” för Stella och för varje agent för sig, där du väljer dess modell, med Claude eller ChatGPT. Med ChatGPT använder det mer av din ChatGPT-kvot. Med Claude debiteras det som extra användning med betalda Claude-krediter, inte ditt abonnemang, så Stella ber dig bekräfta första gången. Reglaget ”Använd Claude Code i stället” är borta." },
          { title: "3D-spel och -scener i Stella", text: "Be Stella om ett 3D-spel eller en 3D-scen så körs det direkt i Stella, utan webbläsare. På Mac ritas allt direkt av grafikkretsen, så även befintliga 3D-webbsidor fungerar som de är. Större spel kan sparas som en enda fil i din Drive och spelas i Stella på din dator." },
        ],
        more: [
          "Live-diktering: dina ord visas i meddelandefältet medan du pratar, och nya eller rättade ord tonar in.",
          "Stella kan skapa, redigera, animera och rendera 3D i Blender, och installerar Baku, en Blender som körs i bakgrunden, när en uppgift behöver det.",
          "HTML-Vyer öppnas snabbare.",
          "Uppdateringar är mer pålitliga på Windows, och när en av dina datorer redan har slagit ihop dina egna ändringar med en uppdatering kan dina andra datorer använda den sammanslagningen utan att vänta på att den startar om.",
          "Dikterad text syns kvar medan ditt skickade meddelande växer för att rymma allt du sa.",
        ],
      },
      nb: {
        title: "Hurtigmodus for Claude og ChatGPT, og 3D-spill i Stella",
        summary: "Slå på hurtigmodus for Claude eller ChatGPT, for Stella og hver agent for seg, og 3D-spill og -scener kjører nå rett i Stella.",
        highlights: [
          { title: "Hurtigmodus for Claude og ChatGPT", text: "Slå på «Hurtigmodus» for Stella og for hver agent for seg, der du velger modellen, med Claude eller ChatGPT. Med ChatGPT bruker den mer av ChatGPT-kvoten din. Med Claude faktureres den som ekstra bruk med betalte Claude-kreditter, ikke abonnementet ditt, så Stella ber deg bekrefte første gang. Bryteren «Bruk Claude Code i stedet» er borte." },
          { title: "3D-spill og -scener i Stella", text: "Be Stella om et 3D-spill eller en 3D-scene, så kjører det rett i Stella, uten nettleser. På Mac tegnes alt direkte av grafikkbrikken, så selv eksisterende 3D-nettsider fungerer som de er. Større spill kan lagres som én fil i Drive-en din og spilles i Stella på datamaskinen." },
        ],
        more: [
          "Direkte diktering: ordene dine dukker opp i meldingsfeltet mens du snakker, og nye eller rettede ord toner inn.",
          "Stella kan lage, redigere, animere og rendre 3D i Blender, og setter opp Baku, en Blender som kjører i bakgrunnen, når en oppgave trenger det.",
          "HTML-Visninger åpnes raskere.",
          "Oppdateringer er mer pålitelige på Windows, og når en av datamaskinene dine allerede har slått sammen dine egne endringer med en oppdatering, kan de andre bruke den sammenslåingen uten å vente på at den starter på nytt.",
          "Diktert tekst forblir synlig mens den sendte meldingen din vokser for å få plass til alt du sa.",
        ],
      },
      da: {
        title: "Hurtig tilstand til Claude og ChatGPT, og 3D-spil i Stella",
        summary: "Slå hurtig tilstand til for Claude eller ChatGPT, for Stella og hver agent for sig, og 3D-spil og -scener kører nu direkte i Stella.",
        highlights: [
          { title: "Hurtig tilstand til Claude og ChatGPT", text: "Slå \"Hurtig tilstand\" til for Stella og for hver agent for sig, der hvor du vælger dens model, med Claude eller ChatGPT. Med ChatGPT bruger den mere af din ChatGPT-kvote. Med Claude afregnes den som ekstra forbrug med betalte Claude-kreditter, ikke dit abonnement, så Stella beder dig bekræfte første gang. Kontakten \"Brug Claude Code i stedet\" er væk." },
          { title: "3D-spil og -scener i Stella", text: "Bed Stella om et 3D-spil eller en 3D-scene, så kører det direkte i Stella, uden browser. På Mac tegnes alt direkte af grafikchippen, så selv eksisterende 3D-websider virker, som de er. Større spil kan gemmes som én fil i dit Drive og spilles i Stella på din computer." },
        ],
        more: [
          "Live-diktering: dine ord vises i beskedfeltet, mens du taler, og nye eller rettede ord toner frem.",
          "Stella kan lave, redigere, animere og rendere 3D i Blender, og sætter Baku op, en Blender der kører i baggrunden, når en opgave kræver det.",
          "HTML-Visninger åbner hurtigere.",
          "Opdateringer er mere pålidelige på Windows, og når en af dine computere allerede har flettet dine egne ændringer ind i en opdatering, kan dine andre computere bruge den fletning uden at vente på, at den genstarter.",
          "Dikteret tekst forbliver synlig, mens din sendte besked vokser, så der er plads til alt, hvad du sagde.",
        ],
      },
      fi: {
        title: "Nopea tila Claudelle ja ChatGPT:lle, ja 3D-pelit Stellassa",
        summary: "Ota nopea tila käyttöön Claudelle tai ChatGPT:lle erikseen Stellalle ja jokaiselle agentille, ja 3D-pelit ja -näkymät toimivat nyt suoraan Stellassa.",
        highlights: [
          { title: "Nopea tila Claudelle ja ChatGPT:lle", text: "Ota ”Nopea tila” käyttöön erikseen Stellalle ja jokaiselle agentille siellä, missä valitset mallin, Claudella tai ChatGPT:llä. ChatGPT:ssä se kuluttaa enemmän ChatGPT-kiintiötäsi. Claudessa se laskutetaan lisäkäyttönä maksullisista Claude-krediiteistä eikä tilauksestasi, joten Stella pyytää vahvistuksen ensimmäisellä kerralla. Kytkin ”Käytä sen sijaan Claude Codea” on poistunut." },
          { title: "3D-pelit ja -kohtaukset Stellassa", text: "Pyydä Stellalta 3D-peliä tai -kohtausta, niin se toimii suoraan Stellassa ilman selainta. Macilla grafiikkapiiri piirtää kaiken suoraan, joten jopa valmiit 3D-verkkosivut toimivat sellaisinaan. Isommat pelit voi tallentaa yhtenä tiedostona Driveesi ja pelata Stellassa tietokoneellasi." },
        ],
        more: [
          "Reaaliaikainen sanelu: sanat ilmestyvät viestikenttään puhuessasi, ja uudet tai korjatut sanat häivytetään esiin.",
          "Stella osaa tehdä, muokata, animoida ja renderöidä 3D:tä Blenderissä, ja ottaa tarvittaessa käyttöön Bakun, taustalla toimivan Blenderin.",
          "HTML-Näkymät avautuvat nopeammin.",
          "Päivitykset toimivat luotettavammin Windowsissa, ja kun yksi tietokoneistasi on jo yhdistänyt omat muutoksesi päivitykseen, muut tietokoneesi voivat käyttää sitä yhdistämistä odottamatta sen uudelleenkäynnistystä.",
          "Sanelemasi teksti pysyy näkyvissä, kun lähetetty viesti kasvaa mahduttamaan kaiken, mitä sanoit.",
        ],
      },
      cs: {
        title: "Rychlý režim pro Claude a ChatGPT a 3D hry ve Stelle",
        summary: "Zapněte rychlý režim Claude nebo ChatGPT zvlášť pro Stellu a pro každého agenta a 3D hry a scény teď běží přímo ve Stelle.",
        highlights: [
          { title: "Rychlý režim pro Claude a ChatGPT", text: "Zapněte „Rychlý režim“ zvlášť pro Stellu a pro každého agenta tam, kde vybíráte jeho model, s Claude nebo ChatGPT. U ChatGPT spotřebuje víc z vašeho limitu ChatGPT. U Claude se účtuje jako využití navíc z placených kreditů Claude, ne z vašeho předplatného, takže se vás Stella poprvé zeptá na potvrzení. Přepínač „Použít místo toho Claude Code“ zmizel." },
          { title: "3D hry a scény ve Stelle", text: "Požádejte Stellu o 3D hru nebo scénu a poběží přímo ve Stelle, bez prohlížeče. Na Macu vše kreslí přímo grafický čip, takže i existující 3D webové stránky fungují beze změn. Větší hry si můžete uložit jako jeden soubor na svůj Drive a hrát je ve Stelle na počítači." },
        ],
        more: [
          "Živé diktování: slova se objevují v poli zprávy, zatímco mluvíte, a nová nebo opravená slova plynule naběhnou.",
          "Stella umí v Blenderu vytvářet, upravovat, animovat a renderovat 3D a když to úkol potřebuje, nastaví Baku, Blender běžící na pozadí.",
          "HTML Zobrazení se otevírají rychleji.",
          "Aktualizace jsou ve Windows spolehlivější, a když jeden z vašich počítačů už sloučil vaše vlastní úpravy s aktualizací, ostatní počítače můžou to sloučení použít, aniž by čekaly na jeho restart.",
          "Nadiktovaný text zůstává vidět, zatímco se odeslaná zpráva zvětšuje, aby se do ní vešlo vše, co jste řekli.",
        ],
      },
      el: {
        title: "Γρήγορη λειτουργία για Claude και ChatGPT, και παιχνίδια 3D στη Stella",
        summary: "Ενεργοποιήστε τη γρήγορη λειτουργία του Claude ή του ChatGPT ξεχωριστά για τη Stella και για κάθε πράκτορα, και τα παιχνίδια και οι σκηνές 3D τρέχουν πλέον μέσα στη Stella.",
        highlights: [
          { title: "Γρήγορη λειτουργία για Claude και ChatGPT", text: "Ενεργοποιήστε τη «Γρήγορη λειτουργία» ξεχωριστά για τη Stella και για κάθε πράκτορα, εκεί που επιλέγετε το μοντέλο του, με Claude ή ChatGPT. Στο ChatGPT καταναλώνει περισσότερο από το όριο του ChatGPT σας. Στο Claude χρεώνεται ως επιπλέον χρήση από πληρωμένες μονάδες Claude, όχι από τη συνδρομή σας, γι' αυτό η Stella σας ζητά επιβεβαίωση την πρώτη φορά. Ο διακόπτης «Χρήση του Claude Code στη θέση του» καταργήθηκε." },
          { title: "Παιχνίδια και σκηνές 3D στη Stella", text: "Ζητήστε από τη Stella ένα παιχνίδι ή μια σκηνή 3D και τρέχει κατευθείαν μέσα στη Stella, χωρίς πρόγραμμα περιήγησης. Σε Mac όλα σχεδιάζονται απευθείας από το τσιπ γραφικών, έτσι ακόμη και υπάρχουσες ιστοσελίδες 3D τρέχουν όπως είναι. Μεγαλύτερα παιχνίδια μπορούν να αποθηκευτούν ως ένα αρχείο στο Drive σας και να παίζονται στη Stella στον υπολογιστή σας." },
        ],
        more: [
          "Ζωντανή υπαγόρευση: οι λέξεις σας εμφανίζονται στο πλαίσιο μηνύματος όσο μιλάτε, και οι νέες ή διορθωμένες λέξεις εμφανίζονται σταδιακά.",
          "Η Stella μπορεί να δημιουργεί, να επεξεργάζεται, να κινεί και να αποδίδει 3D στο Blender, και εγκαθιστά το Baku, ένα Blender που τρέχει στο παρασκήνιο, όταν το χρειάζεται μια εργασία.",
          "Οι Προβολές HTML ανοίγουν πιο γρήγορα.",
          "Οι ενημερώσεις είναι πιο αξιόπιστες στα Windows, και όταν ένας από τους υπολογιστές σας έχει ήδη συγχωνεύσει τις δικές σας αλλαγές σε μια ενημέρωση, οι άλλοι υπολογιστές σας μπορούν να χρησιμοποιήσουν αυτή τη συγχώνευση χωρίς να περιμένουν να επανεκκινήσει.",
          "Το υπαγορευμένο κείμενο μένει ορατό όσο το απεσταλμένο μήνυμα μεγαλώνει για να χωρέσει όλα όσα είπατε.",
        ],
      },
      tr: {
        title: "Claude ve ChatGPT için hızlı mod ve Stella'da 3D oyunlar",
        summary: "Claude veya ChatGPT için hızlı modu Stella ve her aracı için ayrı ayrı açın; 3D oyunlar ve sahneler artık doğrudan Stella'da çalışıyor.",
        highlights: [
          { title: "Claude ve ChatGPT için hızlı mod", text: "Modelini seçtiğiniz yerde, Claude veya ChatGPT ile Stella ve her aracı için \"Hızlı mod\"u ayrı ayrı açın. ChatGPT'de ChatGPT kotanızdan daha fazla harcar. Claude'da aboneliğinizden değil, ücretli Claude kredilerinden ek kullanım olarak faturalandırılır; bu yüzden Stella ilk seferde onayınızı ister. \"Bunun yerine Claude Code'u kullan\" anahtarı kaldırıldı." },
          { title: "Stella'da 3D oyunlar ve sahneler", text: "Stella'dan bir 3D oyun ya da sahne isteyin, tarayıcı olmadan doğrudan Stella'da çalışsın. Mac'te her şey doğrudan grafik çipi tarafından çizilir, böylece mevcut 3D web sayfaları bile olduğu gibi çalışır. Daha büyük oyunlar Drive'ınıza tek bir dosya olarak kaydedilip bilgisayarınızdaki Stella'da oynanabilir." },
        ],
        more: [
          "Canlı dikte: siz konuşurken sözcükleriniz mesaj kutusunda belirir, yeni ya da düzeltilen sözcükler yumuşakça görünür.",
          "Stella, Blender'da 3D oluşturabilir, düzenleyebilir, canlandırabilir ve işleyebilir; bir görev gerektirdiğinde arka planda çalışan bir Blender olan Baku'yu kurar.",
          "HTML Görünümleri daha hızlı açılıyor.",
          "Güncellemeler Windows'ta daha güvenilir; bilgisayarlarınızdan biri kendi değişikliklerinizi bir güncellemeyle zaten birleştirdiyse, diğer bilgisayarlarınız onun yeniden başlamasını beklemeden bu birleştirmeyi kullanabilir.",
          "Gönderilen mesajınız söylediğiniz her şeyi sığdırmak için büyürken dikte ettiğiniz metin görünür kalır.",
        ],
      },
      ro: {
        title: "Mod rapid pentru Claude și ChatGPT, și jocuri 3D în Stella",
        summary: "Activează modul rapid pentru Claude sau ChatGPT, separat pentru Stella și pentru fiecare agent, iar jocurile și scenele 3D rulează acum direct în Stella.",
        highlights: [
          { title: "Mod rapid pentru Claude și ChatGPT", text: "Activează „Mod rapid” separat pentru Stella și pentru fiecare agent, acolo unde îi alegi modelul, cu Claude sau ChatGPT. Pe ChatGPT consumă mai mult din cota ta ChatGPT. Pe Claude se facturează ca utilizare suplimentară din credite Claude plătite, nu din abonamentul tău, așa că Stella îți cere confirmarea prima dată. Comutatorul „Folosește Claude Code în schimb” a dispărut." },
          { title: "Jocuri și scene 3D în Stella", text: "Cere-i Stellei un joc sau o scenă 3D și rulează direct în Stella, fără browser. Pe Mac totul e desenat direct de cipul grafic, așa că până și paginile web 3D existente merg așa cum sunt. Jocurile mai mari pot fi salvate ca un singur fișier în Drive-ul tău și jucate în Stella pe computer." },
        ],
        more: [
          "Dictare live: cuvintele tale apar în caseta de mesaj în timp ce vorbești, iar cuvintele noi sau corectate apar treptat.",
          "Stella poate crea, edita, anima și randa 3D în Blender și configurează Baku, un Blender care rulează în fundal, când o sarcină are nevoie.",
          "Vizualizările HTML se deschid mai repede.",
          "Actualizările sunt mai sigure pe Windows, iar când unul dintre computerele tale a combinat deja propriile tale modificări cu o actualizare, celelalte pot folosi acea combinare fără să aștepte să repornească.",
          "Textul dictat rămâne vizibil cât timp mesajul trimis crește ca să cuprindă tot ce ai spus.",
        ],
      },
      hu: {
        title: "Gyors mód a Claude-hoz és a ChatGPT-hez, és 3D-s játékok Stellában",
        summary: "Kapcsold be a Claude vagy a ChatGPT gyors módját külön Stellának és minden ügynöknek, a 3D-s játékok és jelenetek pedig mostantól közvetlenül Stellában futnak.",
        highlights: [
          { title: "Gyors mód a Claude-hoz és a ChatGPT-hez", text: "Kapcsold be a „Gyors mód” beállítást külön Stellának és minden ügynöknek ott, ahol a modelljét választod, Claude-dal vagy ChatGPT-vel. ChatGPT-nél többet használ a ChatGPT-keretedből. Claude-nál extra használatként, fizetős Claude-kreditekből számlázzák, nem az előfizetésedből, ezért Stella az első alkalommal megerősítést kér. Az „Inkább a Claude Code használata” kapcsoló megszűnt." },
          { title: "3D-s játékok és jelenetek Stellában", text: "Kérj Stellától egy 3D-s játékot vagy jelenetet, és közvetlenül Stellában fut, böngésző nélkül. Macen mindent közvetlenül a grafikus chip rajzol, így még a meglévő 3D-s weboldalak is változatlanul futnak. A nagyobb játékokat egyetlen fájlként mentheted a Drive-odba, és Stellában játszhatsz velük a számítógépeden." },
        ],
        more: [
          "Élő diktálás: a szavaid beszéd közben megjelennek az üzenetmezőben, az új vagy javított szavak pedig finoman előtűnnek.",
          "Stella 3D-t tud készíteni, szerkeszteni, animálni és renderelni Blenderben, és ha egy feladathoz kell, beállítja a Bakut, egy háttérben futó Blendert.",
          "A HTML-Nézetek gyorsabban nyílnak meg.",
          "A frissítések megbízhatóbbak Windowson, és ha az egyik számítógéped már beépítette a saját módosításaidat egy frissítésbe, a többi gép az újraindítására várás nélkül használhatja ezt az egyesítést.",
          "A diktált szöveg látható marad, amíg az elküldött üzeneted megnő, hogy beleférjen minden, amit mondtál.",
        ],
      },
      ar: {
        title: "الوضع السريع لـ Claude وChatGPT، وألعاب ثلاثية الأبعاد في Stella",
        summary: "فعّل الوضع السريع لـ Claude أو ChatGPT لـ Stella ولكل وكيل على حدة، وصارت الألعاب والمشاهد ثلاثية الأبعاد تعمل داخل Stella مباشرة.",
        highlights: [
          { title: "الوضع السريع لـ Claude وChatGPT", text: "فعّل «الوضع السريع» لـ Stella ولكل وكيل على حدة، من حيث تختار نموذجه، مع Claude أو ChatGPT. على ChatGPT يستهلك قدرًا أكبر من حصتك في ChatGPT. وعلى Claude يُحتسب كاستخدام إضافي من أرصدة Claude المدفوعة، لا من اشتراكك، لذا تطلب منك Stella التأكيد في المرة الأولى. أُزيل مفتاح «استخدام Claude Code بدلًا من ذلك»." },
          { title: "ألعاب ومشاهد ثلاثية الأبعاد في Stella", text: "اطلب من Stella لعبة أو مشهدًا ثلاثي الأبعاد فيعمل داخل Stella مباشرة، دون متصفح. على Mac تُرسم مباشرة بشريحة الرسوميات، لذا تعمل حتى صفحات الويب ثلاثية الأبعاد الموجودة كما هي. ويمكن حفظ الألعاب الأكبر كملف واحد في Drive الخاص بك واللعب بها في Stella على حاسوبك." },
        ],
        more: [
          "إملاء مباشر: تظهر كلماتك في مربع الرسالة وأنت تتحدث، وتظهر الكلمات الجديدة أو المصحّحة بتلاشٍ ناعم.",
          "يمكن لـ Stella إنشاء الأعمال ثلاثية الأبعاد وتعديلها وتحريكها وتصييرها في Blender، وتُعِدّ Baku، وهو Blender يعمل في الخلفية، حين تحتاجه مهمة.",
          "تُفتح عروض HTML أسرع.",
          "صارت التحديثات أكثر موثوقية على Windows، وحين يدمج أحد حواسيبك تعديلاتك الخاصة في تحديث، يمكن لحواسيبك الأخرى استخدام ذلك الدمج دون انتظار إعادة تشغيله.",
          "يبقى النص المُملى ظاهرًا بينما تكبر رسالتك المُرسلة لتتّسع لكل ما قلته.",
        ],
      },
      hi: {
        title: "Claude और ChatGPT के लिए तेज़ मोड, और Stella में 3D गेम",
        summary: "Stella और हर एजेंट के लिए अलग-अलग Claude या ChatGPT का तेज़ मोड चालू करें, और 3D गेम और सीन अब सीधे Stella में चलते हैं।",
        highlights: [
          { title: "Claude और ChatGPT के लिए तेज़ मोड", text: "जहाँ आप मॉडल चुनते हैं, वहीं Stella और हर एजेंट के लिए अलग-अलग Claude या ChatGPT के साथ «तेज़ मोड» चालू करें। ChatGPT पर यह आपकी ChatGPT सीमा का ज़्यादा हिस्सा इस्तेमाल करता है। Claude पर इसका बिल आपकी सदस्यता से नहीं, बल्कि पेड Claude क्रेडिट से अतिरिक्त इस्तेमाल के रूप में बनता है, इसलिए पहली बार Stella आपसे पुष्टि माँगती है। «इसके बजाय Claude Code इस्तेमाल करें» स्विच हटा दिया गया है।" },
          { title: "Stella में 3D गेम और सीन", text: "Stella से कोई 3D गेम या सीन माँगिए, और वह बिना ब्राउज़र के सीधे Stella में चलता है। Mac पर सब कुछ सीधे ग्राफ़िक्स चिप पर बनता है, इसलिए पहले से बने 3D वेब पेज भी जैसे हैं वैसे ही चलते हैं। बड़े गेम आपके Drive में एक फ़ाइल के रूप में सेव होकर आपके कंप्यूटर पर Stella में खेले जा सकते हैं।" },
        ],
        more: [
          "लाइव श्रुतलेखन: बोलते-बोलते आपके शब्द मैसेज बॉक्स में आते जाते हैं, और नए या सुधरे हुए शब्द धीरे से उभरते हैं।",
          "Stella, Blender में 3D बना, बदल, एनिमेट और रेंडर कर सकती है, और ज़रूरत पड़ने पर Baku सेट करती है, जो बैकग्राउंड में चलने वाला Blender है।",
          "HTML व्यू अब जल्दी खुलते हैं।",
          "Windows पर अपडेट ज़्यादा भरोसेमंद हैं, और जब आपका कोई कंप्यूटर आपके अपने बदलावों को किसी अपडेट में मिला चुका हो, तो बाकी कंप्यूटर उसके रीस्टार्ट का इंतज़ार किए बिना वही मिलान इस्तेमाल कर सकते हैं।",
          "भेजा गया मैसेज आपकी कही हर बात समाने के लिए बड़ा होता है, तब भी बोलकर लिखा गया टेक्स्ट दिखता रहता है।",
        ],
      },
      id: {
        title: "Mode cepat untuk Claude dan ChatGPT, dan game 3D di Stella",
        summary: "Aktifkan mode cepat Claude atau ChatGPT untuk Stella dan setiap agen secara terpisah, dan game serta adegan 3D kini berjalan langsung di Stella.",
        highlights: [
          { title: "Mode cepat untuk Claude dan ChatGPT", text: "Aktifkan \"Mode cepat\" untuk Stella dan setiap agen secara terpisah, di tempat Anda memilih modelnya, dengan Claude atau ChatGPT. Di ChatGPT, mode ini memakai lebih banyak jatah ChatGPT Anda. Di Claude, mode ini ditagih sebagai penggunaan tambahan dari kredit Claude berbayar, bukan dari langganan Anda, jadi Stella meminta konfirmasi Anda pertama kali. Tombol \"Gunakan Claude Code saja\" sudah dihapus." },
          { title: "Game dan adegan 3D di Stella", text: "Minta Stella membuat game atau adegan 3D, dan itu langsung berjalan di dalam Stella tanpa browser. Di Mac, semuanya digambar langsung oleh chip grafis, jadi halaman web 3D yang sudah ada pun berjalan apa adanya. Game yang lebih besar bisa disimpan sebagai satu file di Drive Anda dan dimainkan di Stella di komputer Anda." },
        ],
        more: [
          "Dikte langsung: kata-kata Anda muncul di kotak pesan saat Anda berbicara, dan kata yang baru atau diperbaiki muncul perlahan.",
          "Stella bisa membuat, mengedit, menganimasikan, dan merender 3D di Blender, dan menyiapkan Baku, Blender yang berjalan di latar belakang, saat tugas memerlukannya.",
          "Tampilan HTML terbuka lebih cepat.",
          "Pembaruan lebih andal di Windows, dan saat salah satu komputer Anda sudah menggabungkan perubahan Anda sendiri ke dalam pembaruan, komputer Anda yang lain bisa memakai penggabungan itu tanpa menunggu komputer tersebut dimulai ulang.",
          "Teks hasil dikte tetap terlihat selagi pesan yang terkirim membesar untuk memuat semua yang Anda katakan.",
        ],
      },
      vi: {
        title: "Chế độ nhanh cho Claude và ChatGPT, và game 3D trong Stella",
        summary: "Bật chế độ nhanh của Claude hoặc ChatGPT riêng cho Stella và cho từng tác nhân, và game cũng như cảnh 3D giờ chạy ngay trong Stella.",
        highlights: [
          { title: "Chế độ nhanh cho Claude và ChatGPT", text: "Bật \"Chế độ nhanh\" riêng cho Stella và cho từng tác nhân, ngay chỗ bạn chọn mô hình, với Claude hoặc ChatGPT. Trên ChatGPT, chế độ này dùng nhiều hạn mức ChatGPT của bạn hơn. Trên Claude, chế độ này được tính phí là mức dùng thêm từ tín dụng Claude trả phí, không phải gói đăng ký của bạn, nên lần đầu Stella sẽ hỏi bạn xác nhận. Công tắc \"Dùng Claude Code thay thế\" đã được bỏ." },
          { title: "Game và cảnh 3D trong Stella", text: "Nhờ Stella làm một game hoặc cảnh 3D, và nó chạy ngay trong Stella, không cần trình duyệt. Trên Mac, mọi thứ được vẽ thẳng bằng chip đồ họa, nên cả những trang web 3D có sẵn cũng chạy nguyên trạng. Game lớn hơn có thể lưu thành một tệp trong Drive của bạn và chơi trong Stella trên máy tính." },
        ],
        more: [
          "Đọc chính tả trực tiếp: lời bạn nói hiện ngay trong ô nhập tin nhắn, và các từ mới hoặc được sửa sẽ hiện dần lên.",
          "Stella có thể tạo, chỉnh sửa, làm hoạt ảnh và kết xuất 3D trong Blender, và cài đặt Baku, một Blender chạy ở chế độ nền, khi tác vụ cần.",
          "Chế độ xem HTML mở nhanh hơn.",
          "Bản cập nhật ổn định hơn trên Windows, và khi một máy tính của bạn đã gộp những thay đổi của riêng bạn vào bản cập nhật, các máy khác có thể dùng ngay lần gộp đó mà không cần chờ máy kia khởi động lại.",
          "Văn bản đọc chính tả vẫn hiển thị trong lúc tin nhắn đã gửi giãn ra để chứa hết những gì bạn nói.",
        ],
      },
      th: {
        title: "โหมดเร็วสำหรับ Claude และ ChatGPT และเกม 3D ใน Stella",
        summary: "เปิดโหมดเร็วของ Claude หรือ ChatGPT แยกกันสำหรับ Stella และเอเจนต์แต่ละตัว และตอนนี้เกมกับฉาก 3D ก็รันใน Stella ได้เลย",
        highlights: [
          { title: "โหมดเร็วสำหรับ Claude และ ChatGPT", text: "เปิด \"โหมดเร็ว\" แยกกันสำหรับ Stella และเอเจนต์แต่ละตัว ตรงที่คุณเลือกโมเดล ได้ทั้ง Claude และ ChatGPT บน ChatGPT จะใช้โควตา ChatGPT ของคุณมากขึ้น บน Claude จะคิดเงินเป็นการใช้งานเพิ่มเติมจากเครดิต Claude แบบเสียเงิน ไม่ใช่จากแพ็กเกจของคุณ Stella จึงขอให้คุณยืนยันในครั้งแรก สวิตช์ \"ใช้ Claude Code แทน\" ถูกนำออกแล้ว" },
          { title: "เกมและฉาก 3D ใน Stella", text: "ขอให้ Stella สร้างเกมหรือฉาก 3D แล้วมันจะรันใน Stella ได้เลยโดยไม่ต้องใช้เบราว์เซอร์ บน Mac ชิปกราฟิกวาดทุกอย่างโดยตรง แม้แต่หน้าเว็บ 3D ที่มีอยู่แล้วก็รันได้ตามเดิม เกมที่ใหญ่ขึ้นบันทึกเป็นไฟล์เดียวใน Drive ของคุณแล้วเล่นใน Stella บนคอมพิวเตอร์ได้" },
        ],
        more: [
          "บอกตามคำพูดแบบสด: คำพูดของคุณขึ้นในช่องข้อความระหว่างที่พูด และคำใหม่หรือคำที่แก้แล้วจะค่อยๆ ปรากฏขึ้น",
          "Stella สร้าง แก้ไข ทำแอนิเมชัน และเรนเดอร์ 3D ใน Blender ได้ และจะตั้งค่า Baku ซึ่งเป็น Blender ที่ทำงานเบื้องหลังเมื่องานต้องใช้",
          "มุมมอง HTML เปิดเร็วขึ้น",
          "การอัปเดตบน Windows เสถียรขึ้น และเมื่อคอมพิวเตอร์เครื่องหนึ่งของคุณรวมการเปลี่ยนแปลงของคุณเข้ากับอัปเดตไว้แล้ว เครื่องอื่นๆ ก็ใช้ผลการรวมนั้นได้โดยไม่ต้องรอเครื่องนั้นรีสตาร์ต",
          "ข้อความที่บอกตามคำพูดยังมองเห็นอยู่ระหว่างที่ข้อความที่ส่งแล้วขยายให้พอกับทุกอย่างที่คุณพูด",
        ],
      },
      he: {
        title: "מצב מהיר ל-Claude ול-ChatGPT, ומשחקי תלת-ממד ב-Stella",
        summary: "אפשר להפעיל מצב מהיר של Claude או ChatGPT בנפרד ל-Stella ולכל סוכן, ומשחקים וסצנות בתלת-ממד רצים עכשיו ישר בתוך Stella.",
        highlights: [
          { title: "מצב מהיר ל-Claude ול-ChatGPT", text: "אפשר להפעיל \"מצב מהיר\" בנפרד ל-Stella ולכל סוכן, במקום שבו בוחרים את המודל שלו, עם Claude או ChatGPT. ב-ChatGPT הוא משתמש ביותר מהמכסה שלך ב-ChatGPT. ב-Claude הוא מחויב כשימוש נוסף מקרדיטים בתשלום של Claude, לא מהמנוי שלך, ולכן בפעם הראשונה Stella מבקשת ממך לאשר. המתג \"שימוש ב-Claude Code במקום\" הוסר." },
          { title: "משחקים וסצנות בתלת-ממד ב-Stella", text: "בקש מ-Stella משחק או סצנה בתלת-ממד, והם ירוצו ישר בתוך Stella, בלי דפדפן. ב-Mac הכול מצויר ישירות בשבב הגרפי, כך שגם דפי אינטרנט קיימים בתלת-ממד רצים כמו שהם. משחקים גדולים יותר אפשר לשמור כקובץ אחד ב-Drive שלך ולשחק בהם ב-Stella במחשב." },
        ],
        more: [
          "הכתבה חיה: המילים שלך מופיעות בתיבת ההודעה בזמן שאתה מדבר, ומילים חדשות או מתוקנות מופיעות בהדרגה.",
          "Stella יכולה ליצור, לערוך, להנפיש ולרנדר תלת-ממד ב-Blender, ומגדירה את Baku, גרסת Blender שרצה ברקע, כשמשימה צריכה אותו.",
          "תצוגות HTML נפתחות מהר יותר.",
          "העדכונים אמינים יותר ב-Windows, וכשאחד המחשבים שלך כבר מיזג את השינויים שלך לתוך עדכון, שאר המחשבים יכולים להשתמש במיזוג הזה בלי לחכות שהוא יופעל מחדש.",
          "הטקסט שהוכתב נשאר גלוי בזמן שההודעה שנשלחה גדלה כדי להכיל את כל מה שאמרת.",
        ],
      },
    },
  },
  {
    date: "2026-12-12",
    release: 106,
    at: "2026-12-12T06:07:10.699Z",
    title: "Cards when Stella needs your OK, and tidy results",
    summary: "When Stella needs your OK she shows a card to pay, send, approve or take over, and products, flights, hotels and bookings in her replies show as tidy cards.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "A card when Stella needs your OK", text: "Before she pays, sends or does something only you should approve, Stella shows a card in the chat. Pay, Send, allow it Just this once or Always, or Take over and do it yourself. Emails always ask first, and a card you've answered shows as answered on every device." },
      { title: "Results as tidy cards", text: "Products, flights, hotels and bookings in a reply show as tidy cards, with the price, times and details at a glance and a button to Buy, Book or Select." },
    ],
    more: [
      "In Settings, Allowed without asking lists everything you've let Stella do with Always, and you can remove any of it. Payments always ask.",
      "Songs from your Drive play right in the chat, and when you open one in the viewer it carries on from the same spot.",
      "View previews in a chat stay with Stella's final reply.",
      "On Mac, Stella no longer asks for Accessibility permission again and again.",
      "HTML Views and Apps can play audio from your Drive.",
      "Updates install more reliably, including on Windows, and new installs keep your own changes to Stella.",
      "See a task's checklist as it runs. When Stella starts a task for you, the Activity pill at the top opens briefly to show you where to find it.",
    ],
    translations: {
      es: {
        title: "Tarjetas cuando Stella necesita tu permiso, y resultados ordenados",
        summary: "Cuando Stella necesita tu permiso te muestra una tarjeta para pagar, enviar, aprobar o tomar el control, y los productos, vuelos, hoteles y reservas de sus respuestas aparecen como tarjetas ordenadas.",
        highlights: [
          { title: "Una tarjeta cuando Stella necesita tu permiso", text: "Antes de pagar, enviar o hacer algo que solo tú deberías aprobar, Stella muestra una tarjeta en el chat. Paga, envía, permítelo «Solo esta vez» o «Siempre», o elige «Tomar el control» y hazlo tú. Los correos siempre preguntan antes, y una tarjeta que ya respondiste aparece como respondida en todos tus dispositivos." },
          { title: "Resultados en tarjetas ordenadas", text: "Los productos, vuelos, hoteles y reservas de una respuesta aparecen como tarjetas ordenadas, con el precio, los horarios y los detalles de un vistazo, y un botón para «Comprar», «Reservar» o «Elegir»." },
        ],
        more: [
          "En Ajustes, «Permitido sin preguntar» muestra todo lo que has dejado hacer a Stella con «Siempre», y puedes quitar cualquier cosa. Los pagos siempre preguntan.",
          "Las canciones de tu Drive suenan directamente en el chat, y si abres una en el visor sigue desde el mismo punto.",
          "Las vistas previas de Vistas en un chat se quedan con la respuesta final de Stella.",
          "En Mac, Stella ya no pide una y otra vez el permiso de Accesibilidad.",
          "Las Vistas y Apps HTML pueden reproducir audio de tu Drive.",
          "Las actualizaciones se instalan de forma más fiable, también en Windows, y las instalaciones nuevas conservan tus propios cambios en Stella.",
          "Ve la lista de pasos de una tarea mientras avanza. Cuando Stella empieza una tarea por ti, «Actividad» arriba se abre un momento para mostrarte dónde encontrarla.",
        ],
      },
      fr: {
        title: "Des cartes quand Stella a besoin de votre accord, et des résultats bien rangés",
        summary: "Quand Stella a besoin de votre accord, elle affiche une carte pour payer, envoyer, autoriser ou prendre la main, et les produits, vols, hôtels et réservations de ses réponses s'affichent en cartes bien rangées.",
        highlights: [
          { title: "Une carte quand Stella a besoin de votre accord", text: "Avant de payer, d'envoyer ou de faire quelque chose que vous seul devriez approuver, Stella affiche une carte dans la discussion. Payez, envoyez, autorisez « Juste cette fois » ou « Toujours », ou choisissez « Prendre la main » pour le faire vous-même. Les e-mails demandent toujours avant, et une carte à laquelle vous avez répondu apparaît comme répondue sur tous vos appareils." },
          { title: "Des résultats en cartes bien rangées", text: "Les produits, vols, hôtels et réservations d'une réponse s'affichent en cartes bien rangées, avec le prix, les horaires et les détails d'un coup d'œil, et un bouton « Acheter », « Réserver » ou « Choisir »." },
        ],
        more: [
          "Dans Paramètres, « Autorisé sans demander » liste tout ce que vous avez permis à Stella avec « Toujours », et vous pouvez en retirer n'importe quel élément. Les paiements demandent toujours.",
          "Les morceaux de votre Drive se lisent directement dans la discussion, et si vous en ouvrez un dans la visionneuse, il reprend au même endroit.",
          "Les aperçus de Vues dans une discussion restent avec la réponse finale de Stella.",
          "Sur Mac, Stella ne redemande plus sans cesse l'autorisation Accessibilité.",
          "Les Vues et Apps HTML peuvent lire l'audio de votre Drive.",
          "Les mises à jour s'installent de façon plus fiable, y compris sous Windows, et les nouvelles installations gardent vos propres modifications de Stella.",
          "Suivez la liste des étapes d'une tâche pendant qu'elle avance. Quand Stella lance une tâche pour vous, « Activité » en haut s'ouvre un instant pour vous montrer où la trouver.",
        ],
      },
      de: {
        title: "Karten, wenn Stella dein OK braucht, und übersichtliche Ergebnisse",
        summary: "Wenn Stella dein OK braucht, zeigt sie eine Karte zum Bezahlen, Senden, Erlauben oder Übernehmen, und Produkte, Flüge, Hotels und Buchungen in ihren Antworten erscheinen als übersichtliche Karten.",
        highlights: [
          { title: "Eine Karte, wenn Stella dein OK braucht", text: "Bevor sie bezahlt, etwas sendet oder etwas tut, das nur du freigeben solltest, zeigt Stella eine Karte im Chat. Bezahle, sende, erlaube es „Nur dieses Mal“ oder „Immer“, oder wähle „Übernehmen“ und mach es selbst. E-Mails fragen immer vorher, und eine Karte, die du beantwortet hast, erscheint auf all deinen Geräten als beantwortet." },
          { title: "Ergebnisse als übersichtliche Karten", text: "Produkte, Flüge, Hotels und Buchungen in einer Antwort erscheinen als übersichtliche Karten, mit Preis, Zeiten und Details auf einen Blick und einem Button: „Kaufen“, „Buchen“ oder „Wählen“." },
        ],
        more: [
          "In den Einstellungen listet „Ohne Nachfrage erlaubt“ alles auf, was du Stella mit „Immer“ erlaubt hast, und du kannst jeden Eintrag entfernen. Zahlungen fragen immer.",
          "Songs aus deinem Drive spielen direkt im Chat, und wenn du einen im Betrachter öffnest, läuft er an derselben Stelle weiter.",
          "Vorschauen von Ansichten im Chat bleiben bei Stellas letzter Antwort.",
          "Auf dem Mac fragt Stella nicht mehr immer wieder nach der Berechtigung für Bedienungshilfen.",
          "HTML-Ansichten und -Apps können Audio aus deinem Drive abspielen.",
          "Updates installieren sich zuverlässiger, auch unter Windows, und neue Installationen behalten deine eigenen Änderungen an Stella.",
          "Sieh die Checkliste einer Aufgabe, während sie läuft. Wenn Stella eine Aufgabe für dich startet, öffnet sich „Aktivität“ oben kurz, um dir zu zeigen, wo du sie findest.",
        ],
      },
      it: {
        title: "Schede quando Stella ha bisogno del tuo ok, e risultati in ordine",
        summary: "Quando Stella ha bisogno del tuo ok mostra una scheda per pagare, inviare, approvare o prendere il controllo, e prodotti, voli, hotel e prenotazioni nelle sue risposte appaiono come schede ordinate.",
        highlights: [
          { title: "Una scheda quando Stella ha bisogno del tuo ok", text: "Prima di pagare, inviare o fare qualcosa che dovresti approvare solo tu, Stella mostra una scheda nella chat. Paga, invia, consenti «Solo questa volta» o «Sempre», oppure scegli «Prendi il controllo» e fallo tu. Le email chiedono sempre prima, e una scheda a cui hai risposto risulta risposta su tutti i tuoi dispositivi." },
          { title: "Risultati in schede ordinate", text: "Prodotti, voli, hotel e prenotazioni in una risposta appaiono come schede ordinate, con prezzo, orari e dettagli a colpo d'occhio e un pulsante: «Compra», «Prenota» o «Scegli»." },
        ],
        more: [
          "In Impostazioni, «Consentito senza chiedere» elenca tutto ciò che hai permesso a Stella con «Sempre», e puoi togliere qualsiasi voce. I pagamenti chiedono sempre.",
          "Le canzoni del tuo Drive si ascoltano direttamente nella chat, e se ne apri una nel visualizzatore riprende dallo stesso punto.",
          "Le anteprime delle Viste in una chat restano con la risposta finale di Stella.",
          "Su Mac, Stella non chiede più continuamente il permesso di Accessibilità.",
          "Le Viste e le App HTML possono riprodurre l'audio del tuo Drive.",
          "Gli aggiornamenti si installano in modo più affidabile, anche su Windows, e le nuove installazioni mantengono le tue modifiche a Stella.",
          "Guarda la checklist di un'attività mentre procede. Quando Stella avvia un'attività per te, «Attività» in alto si apre un attimo per mostrarti dove trovarla.",
        ],
      },
      pt: {
        title: "Cartões quando a Stella precisa do seu ok, e resultados organizados",
        summary: "Quando a Stella precisa do seu ok, ela mostra um cartão para pagar, enviar, aprovar ou assumir, e produtos, voos, hotéis e reservas nas respostas dela aparecem como cartões organizados.",
        highlights: [
          { title: "Um cartão quando a Stella precisa do seu ok", text: "Antes de pagar, enviar ou fazer algo que só você deveria aprovar, a Stella mostra um cartão no chat. Pague, envie, permita «Só desta vez» ou «Sempre», ou escolha «Assumir» e faça você mesmo. E-mails sempre perguntam antes, e um cartão que você já respondeu aparece como respondido em todos os seus dispositivos." },
          { title: "Resultados em cartões organizados", text: "Produtos, voos, hotéis e reservas numa resposta aparecem como cartões organizados, com preço, horários e detalhes num relance e um botão: «Comprar», «Reservar» ou «Escolher»." },
        ],
        more: [
          "Em Configurações, «Permitido sem perguntar» lista tudo o que você deixou a Stella fazer com «Sempre», e você pode remover qualquer item. Pagamentos sempre perguntam.",
          "Músicas do seu Drive tocam direto no chat, e quando você abre uma no visualizador ela continua do mesmo ponto.",
          "Prévias de Visualizações num chat ficam junto da resposta final da Stella.",
          "No Mac, a Stella não pede mais a permissão de Acessibilidade toda hora.",
          "Visualizações e Apps HTML podem tocar áudio do seu Drive.",
          "As atualizações instalam de forma mais confiável, inclusive no Windows, e instalações novas mantêm as suas próprias mudanças na Stella.",
          "Veja a lista de etapas de uma tarefa enquanto ela roda. Quando a Stella começa uma tarefa para você, «Atividade» no topo se abre por um instante para mostrar onde encontrá-la.",
        ],
      },
      nl: {
        title: "Kaarten als Stella je akkoord nodig heeft, en overzichtelijke resultaten",
        summary: "Als Stella je akkoord nodig heeft, toont ze een kaart om te betalen, te versturen, toe te staan of over te nemen, en producten, vluchten, hotels en boekingen in haar antwoorden verschijnen als overzichtelijke kaarten.",
        highlights: [
          { title: "Een kaart als Stella je akkoord nodig heeft", text: "Voordat ze betaalt, iets verstuurt of iets doet wat alleen jij zou moeten goedkeuren, toont Stella een kaart in de chat. Betaal, verstuur, sta het 'Alleen deze keer' of 'Altijd' toe, of kies 'Overnemen' en doe het zelf. E-mails vragen het altijd eerst, en een kaart die je hebt beantwoord, staat op al je apparaten als beantwoord." },
          { title: "Resultaten als overzichtelijke kaarten", text: "Producten, vluchten, hotels en boekingen in een antwoord verschijnen als overzichtelijke kaarten, met prijs, tijden en details in één oogopslag en een knop: 'Kopen', 'Boeken' of 'Kiezen'." },
        ],
        more: [
          "In Instellingen toont 'Toegestaan zonder te vragen' alles wat je Stella met 'Altijd' hebt toegestaan, en je kunt alles weer weghalen. Betalingen vragen het altijd.",
          "Nummers uit je Drive spelen direct in de chat, en als je er een opent in de viewer, gaat hij verder op dezelfde plek.",
          "Voorvertoningen van Weergaven in een chat blijven bij Stella's laatste antwoord.",
          "Op de Mac vraagt Stella niet meer steeds opnieuw om toestemming voor Toegankelijkheid.",
          "HTML-Weergaven en -Apps kunnen audio uit je Drive afspelen.",
          "Updates installeren betrouwbaarder, ook op Windows, en nieuwe installaties houden je eigen wijzigingen aan Stella.",
          "Bekijk de checklist van een taak terwijl die loopt. Als Stella een taak voor je start, gaat 'Activiteit' bovenaan even open om je te laten zien waar je die vindt.",
        ],
      },
      ru: {
        title: "Карточки, когда Stella нужно ваше согласие, и аккуратные результаты",
        summary: "Когда Stella нужно ваше согласие, она показывает карточку, чтобы оплатить, отправить, разрешить или взять управление, а товары, рейсы, отели и брони в её ответах выглядят как аккуратные карточки.",
        highlights: [
          { title: "Карточка, когда Stella нужно ваше согласие", text: "Прежде чем оплатить, отправить или сделать то, что должны одобрить только вы, Stella показывает карточку в чате. Оплатите, отправьте, разрешите «Только в этот раз» или «Всегда» либо выберите «Взять управление» и сделайте всё сами. Письма всегда спрашивают заранее, а карточка, на которую вы ответили, отображается как отвеченная на всех ваших устройствах." },
          { title: "Результаты в аккуратных карточках", text: "Товары, рейсы, отели и брони в ответе выглядят как аккуратные карточки: цена, время и подробности видны сразу, а кнопка позволяет «Купить», «Забронировать» или «Выбрать»." },
        ],
        more: [
          "В Настройках раздел «Разрешено без вопросов» показывает всё, что вы разрешили Stella с помощью «Всегда», и любой пункт можно убрать. Платежи всегда спрашивают.",
          "Песни из вашего Drive играют прямо в чате, а если открыть песню в просмотрщике, она продолжит с того же места.",
          "Предпросмотры Представлений в чате остаются рядом с последним ответом Stella.",
          "На Mac Stella больше не просит снова и снова разрешение «Универсальный доступ».",
          "HTML-Представления и Приложения могут воспроизводить аудио из вашего Drive.",
          "Обновления устанавливаются надёжнее, в том числе в Windows, а новые установки сохраняют ваши собственные изменения в Stella.",
          "Следите за списком шагов задачи, пока она выполняется. Когда Stella начинает задачу для вас, «Активность» вверху ненадолго раскрывается и показывает, где её найти.",
        ],
      },
      ja: {
        title: "Stella が確認を求めるときのカードと、見やすい結果",
        summary: "Stella はあなたの確認が必要なとき、支払い、送信、許可、操作の交代のためのカードを表示します。返信内の商品、フライト、ホテル、予約は見やすいカードで表示されます。",
        highlights: [
          { title: "確認が必要なときはカードで", text: "支払いや送信など、あなたが承認すべきことをする前に、Stella はチャットにカードを表示します。支払う、送信する、「今回だけ」または「常に」許可する、あるいは「操作を代わる」で自分で行うこともできます。メールは必ず事前に確認し、回答したカードはすべてのデバイスで回答済みとして表示されます。" },
          { title: "結果を見やすいカードで", text: "返信内の商品、フライト、ホテル、予約は見やすいカードで表示され、価格や時間、詳細がひと目でわかります。「購入」「予約」「選択」のボタンもあります。" },
        ],
        more: [
          "設定の「確認なしで許可」に、「常に」で Stella に許可したものが一覧表示され、どれでも取り消せます。支払いは毎回確認します。",
          "Drive の曲をチャット内でそのまま再生でき、ビューアで開くと同じ位置から続きが流れます。",
          "チャット内のビューのプレビューは、Stella の最終的な返信と一緒に残ります。",
          "Mac で、Stella がアクセシビリティの許可を何度も求めなくなりました。",
          "HTML ビューとアプリで Drive の音声を再生できます。",
          "Windows を含め、アップデートのインストールがより確実になり、新しくインストールしても Stella に加えた自分の変更が残ります。",
          "タスクのチェックリストを進行中に確認できます。Stella があなたのためにタスクを始めると、上部の「アクティビティ」が少しのあいだ開き、どこで見られるかを教えてくれます。",
        ],
      },
      "zh-Hans": {
        title: "需要你同意时的卡片，和整齐的结果",
        summary: "Stella 需要你同意时，会显示一张卡片，让你付款、发送、允许或接管；她回复里的商品、航班、酒店和预订会以整齐的卡片显示。",
        highlights: [
          { title: "需要你同意时，出现一张卡片", text: "在付款、发送或做只有你能批准的事之前，Stella 会在聊天里显示一张卡片。你可以付款、发送，选择“仅此一次”或“始终”允许，或点“接管”自己来做。邮件每次都会先问你，你回答过的卡片在所有设备上都会显示为已回答。" },
          { title: "结果以整齐的卡片显示", text: "回复里的商品、航班、酒店和预订会以整齐的卡片显示，价格、时间和详情一目了然，还有“购买”“预订”或“选择”按钮。" },
        ],
        more: [
          "在设置的“无需询问即可执行”里，可以看到你用“始终”允许 Stella 做的所有事，任何一项都可以移除。付款每次都会询问。",
          "Drive 里的歌曲可以直接在聊天里播放，在查看器中打开时会从同一位置接着放。",
          "聊天里的视图预览会和 Stella 的最终回复留在一起。",
          "在 Mac 上，Stella 不再反复请求辅助功能权限。",
          "HTML 视图和应用可以播放你 Drive 里的音频。",
          "更新安装得更可靠，Windows 上也是如此；新安装也会保留你对 Stella 做的修改。",
          "任务进行时可以看到它的清单。Stella 替你开始任务时，顶部的“活动”会短暂展开，告诉你在哪里能找到它。",
        ],
      },
      "zh-Hant": {
        title: "需要你同意時的卡片，和整齊的結果",
        summary: "Stella 需要你同意時，會顯示一張卡片，讓你付款、傳送、允許或接手；她回覆裡的商品、航班、飯店和預訂會以整齊的卡片顯示。",
        highlights: [
          { title: "需要你同意時，出現一張卡片", text: "在付款、傳送或做只有你能核准的事之前，Stella 會在聊天裡顯示一張卡片。你可以付款、傳送，選擇「僅此一次」或「一律」允許，或點「接手」自己來做。電子郵件每次都會先問你，你回答過的卡片在所有裝置上都會顯示為已回答。" },
          { title: "結果以整齊的卡片顯示", text: "回覆裡的商品、航班、飯店和預訂會以整齊的卡片顯示，價格、時間和詳細資訊一目瞭然，還有「購買」「預訂」或「選擇」按鈕。" },
        ],
        more: [
          "在設定的「無需詢問即可執行」裡，可以看到你用「一律」允許 Stella 做的所有事，任何一項都可以移除。付款每次都會詢問。",
          "Drive 裡的歌曲可以直接在聊天裡播放，在檢視器中開啟時會從同一位置接著播。",
          "聊天裡的檢視預覽會和 Stella 的最終回覆留在一起。",
          "在 Mac 上，Stella 不再反覆要求輔助使用權限。",
          "HTML 檢視和應用程式可以播放你 Drive 裡的音訊。",
          "更新安裝得更可靠，Windows 上也一樣；新安裝也會保留你對 Stella 做的修改。",
          "工作進行時可以看到它的檢查清單。Stella 替你開始一項工作時，頂端的「活動」會短暫展開，告訴你在哪裡能找到它。",
        ],
      },
      ko: {
        title: "확인이 필요할 때 나오는 카드와 깔끔한 결과",
        summary: "Stella가 확인이 필요할 때 결제, 보내기, 허용, 직접 하기 카드를 보여 주고, 답변 속 상품, 항공편, 호텔, 예약은 깔끔한 카드로 보입니다.",
        highlights: [
          { title: "확인이 필요할 때는 카드로", text: "결제하거나 보내는 등 내가 승인해야 할 일을 하기 전에 Stella가 채팅에 카드를 보여 줍니다. 결제하거나 보내거나, '이번 한 번만' 또는 '항상' 허용하거나, '직접 하기'를 골라 직접 할 수 있습니다. 이메일은 항상 먼저 묻고, 답한 카드는 모든 기기에서 답한 것으로 표시됩니다." },
          { title: "결과를 깔끔한 카드로", text: "답변 속 상품, 항공편, 호텔, 예약이 깔끔한 카드로 보여 가격, 시간, 세부 정보를 한눈에 볼 수 있고, '구매', '예약', '선택' 버튼도 있습니다." },
        ],
        more: [
          "설정의 '묻지 않고 허용'에서 '항상'으로 Stella에게 허용한 것을 모두 보고 무엇이든 없앨 수 있습니다. 결제는 항상 묻습니다.",
          "Drive의 노래를 채팅에서 바로 재생할 수 있고, 뷰어에서 열면 같은 지점부터 이어서 재생됩니다.",
          "채팅 속 뷰 미리보기가 Stella의 마지막 답변과 함께 남습니다.",
          "Mac에서 Stella가 손쉬운 사용 권한을 더 이상 계속 묻지 않습니다.",
          "HTML 뷰와 앱에서 Drive의 오디오를 재생할 수 있습니다.",
          "Windows를 포함해 업데이트가 더 안정적으로 설치되고, 새로 설치해도 Stella에 직접 한 변경 사항이 유지됩니다.",
          "작업이 진행되는 동안 체크리스트를 볼 수 있습니다. Stella가 작업을 시작하면 위쪽의 '활동'이 잠깐 펼쳐져 어디서 볼 수 있는지 알려 줍니다.",
        ],
      },
      pl: {
        title: "Karty, gdy Stella potrzebuje twojej zgody, i uporządkowane wyniki",
        summary: "Gdy Stella potrzebuje twojej zgody, pokazuje kartę, by zapłacić, wysłać, zezwolić lub przejąć, a produkty, loty, hotele i rezerwacje w jej odpowiedziach pojawiają się jako uporządkowane karty.",
        highlights: [
          { title: "Karta, gdy Stella potrzebuje twojej zgody", text: "Zanim zapłaci, coś wyśle albo zrobi coś, co powinieneś zatwierdzić tylko ty, Stella pokazuje kartę w czacie. Zapłać, wyślij, zezwól „Tylko tym razem” lub „Zawsze” albo wybierz „Przejmij” i zrób to sam. E-maile zawsze najpierw pytają, a karta, na którą odpowiesz, jest oznaczona jako odpowiedziana na wszystkich twoich urządzeniach." },
          { title: "Wyniki w uporządkowanych kartach", text: "Produkty, loty, hotele i rezerwacje w odpowiedzi pojawiają się jako uporządkowane karty, z ceną, godzinami i szczegółami na pierwszy rzut oka oraz przyciskiem „Kup”, „Zarezerwuj” lub „Wybierz”." },
        ],
        more: [
          "W Ustawieniach lista „Dozwolone bez pytania” pokazuje wszystko, na co pozwoliłeś Stelli przez „Zawsze”, i możesz usunąć każdą pozycję. Płatności zawsze pytają.",
          "Utwory z twojego Drive grają od razu w czacie, a gdy otworzysz któryś w podglądzie, gra dalej od tego samego miejsca.",
          "Podglądy Widoków w czacie zostają przy ostatniej odpowiedzi Stelli.",
          "Na Macu Stella nie prosi już w kółko o uprawnienie Dostępność.",
          "Widoki i Aplikacje HTML mogą odtwarzać dźwięk z twojego Drive.",
          "Aktualizacje instalują się pewniej, także na Windows, a nowe instalacje zachowują twoje własne zmiany w Stelli.",
          "Śledź listę kroków zadania w trakcie. Gdy Stella zaczyna zadanie dla ciebie, „Aktywność” u góry na chwilę się rozwija, by pokazać, gdzie ją znaleźć.",
        ],
      },
      sv: {
        title: "Kort när Stella behöver ditt OK, och prydliga resultat",
        summary: "När Stella behöver ditt OK visar hon ett kort för att betala, skicka, tillåta eller ta över, och produkter, flyg, hotell och bokningar i hennes svar visas som prydliga kort.",
        highlights: [
          { title: "Ett kort när Stella behöver ditt OK", text: "Innan hon betalar, skickar eller gör något som bara du ska godkänna visar Stella ett kort i chatten. Betala, skicka, tillåt ”Bara den här gången” eller ”Alltid”, eller välj ”Ta över” och gör det själv. Mejl frågar alltid först, och ett kort du har svarat på visas som besvarat på alla dina enheter." },
          { title: "Resultat som prydliga kort", text: "Produkter, flyg, hotell och bokningar i ett svar visas som prydliga kort, med pris, tider och detaljer i en blick och en knapp: ”Köp”, ”Boka” eller ”Välj”." },
        ],
        more: [
          "I Inställningar listar ”Tillåtet utan att fråga” allt du har låtit Stella göra med ”Alltid”, och du kan ta bort vad som helst. Betalningar frågar alltid.",
          "Låtar från din Drive spelas direkt i chatten, och när du öppnar en i visaren fortsätter den från samma ställe.",
          "Förhandsvisningar av Vyer i en chatt stannar hos Stellas sista svar.",
          "På Mac frågar Stella inte längre om behörighet för Hjälpmedel om och om igen.",
          "HTML-Vyer och -Appar kan spela upp ljud från din Drive.",
          "Uppdateringar installeras mer pålitligt, även på Windows, och nya installationer behåller dina egna ändringar i Stella.",
          "Se en uppgifts checklista medan den pågår. När Stella startar en uppgift åt dig öppnas ”Aktivitet” högst upp en kort stund för att visa var du hittar den.",
        ],
      },
      nb: {
        title: "Kort når Stella trenger ditt OK, og ryddige resultater",
        summary: "Når Stella trenger ditt OK, viser hun et kort for å betale, sende, tillate eller ta over, og produkter, fly, hoteller og bestillinger i svarene hennes vises som ryddige kort.",
        highlights: [
          { title: "Et kort når Stella trenger ditt OK", text: "Før hun betaler, sender eller gjør noe bare du bør godkjenne, viser Stella et kort i chatten. Betal, send, tillat «Bare denne gangen» eller «Alltid», eller velg «Ta over» og gjør det selv. E-post spør alltid først, og et kort du har svart på, vises som besvart på alle enhetene dine." },
          { title: "Resultater som ryddige kort", text: "Produkter, fly, hoteller og bestillinger i et svar vises som ryddige kort, med pris, tider og detaljer med ett blikk og en knapp: «Kjøp», «Bestill» eller «Velg»." },
        ],
        more: [
          "I Innstillinger viser «Tillatt uten å spørre» alt du har latt Stella gjøre med «Alltid», og du kan fjerne hva som helst. Betalinger spør alltid.",
          "Sanger fra Drive-en din spilles rett i chatten, og når du åpner en i visningsprogrammet, fortsetter den fra samme sted.",
          "Forhåndsvisninger av Visninger i en chat blir værende ved Stellas siste svar.",
          "På Mac spør ikke Stella lenger om tillatelse for Tilgjengelighet igjen og igjen.",
          "HTML-Visninger og -Apper kan spille av lyd fra Drive-en din.",
          "Oppdateringer installeres mer pålitelig, også på Windows, og nye installasjoner beholder dine egne endringer i Stella.",
          "Se sjekklisten til en oppgave mens den pågår. Når Stella starter en oppgave for deg, åpnes «Aktivitet» øverst et øyeblikk for å vise deg hvor du finner den.",
        ],
      },
      da: {
        title: "Kort når Stella har brug for dit OK, og overskuelige resultater",
        summary: "Når Stella har brug for dit OK, viser hun et kort til at betale, sende, tillade eller overtage, og produkter, fly, hoteller og bookinger i hendes svar vises som overskuelige kort.",
        highlights: [
          { title: "Et kort når Stella har brug for dit OK", text: "Før hun betaler, sender eller gør noget, kun du bør godkende, viser Stella et kort i chatten. Betal, send, tillad \"Kun denne gang\" eller \"Altid\", eller vælg \"Overtag\" og gør det selv. E-mails spørger altid først, og et kort, du har svaret på, vises som besvaret på alle dine enheder." },
          { title: "Resultater som overskuelige kort", text: "Produkter, fly, hoteller og bookinger i et svar vises som overskuelige kort med pris, tider og detaljer på et øjeblik og en knap: \"Køb\", \"Book\" eller \"Vælg\"." },
        ],
        more: [
          "I Indstillinger viser \"Tilladt uden at spørge\" alt, hvad du har ladet Stella gøre med \"Altid\", og du kan fjerne hvad som helst. Betalinger spørger altid.",
          "Sange fra dit Drive afspilles direkte i chatten, og når du åbner en i fremviseren, fortsætter den fra samme sted.",
          "Forhåndsvisninger af Visninger i en chat bliver ved Stellas sidste svar.",
          "På Mac beder Stella ikke længere om tilladelse til Tilgængelighed igen og igen.",
          "HTML-Visninger og -Apps kan afspille lyd fra dit Drive.",
          "Opdateringer installeres mere pålideligt, også på Windows, og nye installationer beholder dine egne ændringer af Stella.",
          "Se en opgaves tjekliste, mens den kører. Når Stella starter en opgave for dig, åbner \"Aktivitet\" øverst sig et øjeblik for at vise dig, hvor du finder den.",
        ],
      },
      fi: {
        title: "Kortit, kun Stella tarvitsee lupasi, ja selkeät tulokset",
        summary: "Kun Stella tarvitsee lupasi, hän näyttää kortin maksamiseen, lähettämiseen, sallimiseen tai ohjien ottamiseen, ja hänen vastaustensa tuotteet, lennot, hotellit ja varaukset näkyvät selkeinä kortteina.",
        highlights: [
          { title: "Kortti, kun Stella tarvitsee lupasi", text: "Ennen kuin Stella maksaa, lähettää tai tekee jotain, minkä vain sinun pitäisi hyväksyä, hän näyttää keskustelussa kortin. Maksa, lähetä, salli ”Vain tämän kerran” tai ”Aina”, tai valitse ”Ota ohjat” ja tee se itse. Sähköpostit kysyvät aina ensin, ja kortti, johon olet vastannut, näkyy vastattuna kaikilla laitteillasi." },
          { title: "Tulokset selkeinä kortteina", text: "Vastauksen tuotteet, lennot, hotellit ja varaukset näkyvät selkeinä kortteina, joissa hinta, ajat ja tiedot näkyvät yhdellä silmäyksellä, ja painikkeella voi valita ”Osta”, ”Varaa” tai ”Valitse”." },
        ],
        more: [
          "Asetusten ”Sallittu kysymättä” näyttää kaiken, minkä olet sallinut Stellalle valinnalla ”Aina”, ja voit poistaa minkä tahansa. Maksut kysyvät aina.",
          "Driven kappaleet soivat suoraan keskustelussa, ja kun avaat kappaleen katseluohjelmassa, se jatkuu samasta kohdasta.",
          "Keskustelun Näkymien esikatselut pysyvät Stellan viimeisen vastauksen luona.",
          "Macissa Stella ei enää pyydä Käyttöapu-lupaa yhä uudelleen.",
          "HTML-Näkymät ja -Sovellukset voivat toistaa ääntä Drivestasi.",
          "Päivitykset asentuvat luotettavammin, myös Windowsissa, ja uudet asennukset säilyttävät omat muutoksesi Stellaan.",
          "Näet tehtävän tarkistuslistan sen edetessä. Kun Stella aloittaa tehtävän puolestasi, yläreunan ”Toiminta” avautuu hetkeksi näyttääkseen, mistä sen löydät.",
        ],
      },
      cs: {
        title: "Karty, když Stella potřebuje váš souhlas, a přehledné výsledky",
        summary: "Když Stella potřebuje váš souhlas, ukáže kartu, kde můžete zaplatit, odeslat, povolit nebo převzít, a produkty, lety, hotely a rezervace v jejích odpovědích se zobrazují jako přehledné karty.",
        highlights: [
          { title: "Karta, když Stella potřebuje váš souhlas", text: "Než zaplatí, něco odešle nebo udělá něco, co byste měli schválit jen vy, ukáže Stella v chatu kartu. Zaplaťte, odešlete, povolte „Jen tentokrát“ nebo „Vždy“, nebo zvolte „Převzít“ a udělejte to sami. E-maily se vždy nejdřív zeptají a karta, na kterou jste odpověděli, se na všech vašich zařízeních ukáže jako zodpovězená." },
          { title: "Výsledky v přehledných kartách", text: "Produkty, lety, hotely a rezervace v odpovědi se zobrazují jako přehledné karty s cenou, časy a podrobnostmi na první pohled a tlačítkem „Koupit“, „Rezervovat“ nebo „Vybrat“." },
        ],
        more: [
          "V Nastavení ukazuje „Povoleno bez ptaní“ vše, co jste Stelle povolili volbou „Vždy“, a cokoli z toho můžete odebrat. Platby se ptají vždy.",
          "Skladby z vašeho Drive hrají přímo v chatu, a když některou otevřete v prohlížeči, pokračuje od stejného místa.",
          "Náhledy Zobrazení v chatu zůstávají u poslední odpovědi Stelly.",
          "Na Macu Stella už nežádá znovu a znovu o oprávnění Zpřístupnění.",
          "HTML Zobrazení a Aplikace můžou přehrávat zvuk z vašeho Drive.",
          "Aktualizace se instalují spolehlivěji, i ve Windows, a nové instalace si ponechají vaše vlastní úpravy Stelly.",
          "Sledujte kontrolní seznam úlohy, zatímco běží. Když Stella pro vás spustí úlohu, „Aktivita“ nahoře se na chvíli rozbalí a ukáže, kde ji najdete.",
        ],
      },
      el: {
        title: "Κάρτες όταν η Stella χρειάζεται την έγκρισή σας, και τακτοποιημένα αποτελέσματα",
        summary: "Όταν η Stella χρειάζεται την έγκρισή σας, δείχνει μια κάρτα για πληρωμή, αποστολή, άδεια ή ανάληψη, και τα προϊόντα, οι πτήσεις, τα ξενοδοχεία και οι κρατήσεις στις απαντήσεις της εμφανίζονται ως τακτοποιημένες κάρτες.",
        highlights: [
          { title: "Μια κάρτα όταν η Stella χρειάζεται την έγκρισή σας", text: "Πριν πληρώσει, στείλει ή κάνει κάτι που μόνο εσείς πρέπει να εγκρίνετε, η Stella δείχνει μια κάρτα στη συνομιλία. Πληρώστε, στείλτε, επιτρέψτε το «Μόνο αυτή τη φορά» ή «Πάντα», ή επιλέξτε «Ανάληψη» και κάντε το μόνοι σας. Τα email ρωτούν πάντα πρώτα, και μια κάρτα που απαντήσατε εμφανίζεται ως απαντημένη σε όλες τις συσκευές σας." },
          { title: "Αποτελέσματα σε τακτοποιημένες κάρτες", text: "Προϊόντα, πτήσεις, ξενοδοχεία και κρατήσεις σε μια απάντηση εμφανίζονται ως τακτοποιημένες κάρτες, με τιμή, ώρες και λεπτομέρειες με μια ματιά και ένα κουμπί «Αγορά», «Κράτηση» ή «Επιλογή»." },
        ],
        more: [
          "Στις Ρυθμίσεις, το «Επιτρέπεται χωρίς ερώτηση» δείχνει όλα όσα επιτρέψατε στη Stella με το «Πάντα», και μπορείτε να αφαιρέσετε οτιδήποτε. Οι πληρωμές ρωτούν πάντα.",
          "Τα τραγούδια από το Drive σας παίζουν απευθείας στη συνομιλία, και όταν ανοίξετε ένα στο πρόγραμμα προβολής, συνεχίζει από το ίδιο σημείο.",
          "Οι προεπισκοπήσεις Προβολών σε μια συνομιλία μένουν μαζί με την τελική απάντηση της Stella.",
          "Σε Mac, η Stella δεν ζητά πια ξανά και ξανά την άδεια Προσβασιμότητας.",
          "Οι Προβολές και οι Εφαρμογές HTML μπορούν να παίζουν ήχο από το Drive σας.",
          "Οι ενημερώσεις εγκαθίστανται πιο αξιόπιστα, και στα Windows, και οι νέες εγκαταστάσεις κρατούν τις δικές σας αλλαγές στη Stella.",
          "Δείτε τη λίστα ελέγχου μιας εργασίας όσο εκτελείται. Όταν η Stella ξεκινά μια εργασία για εσάς, η «Δραστηριότητα» στο πάνω μέρος ανοίγει για λίγο για να σας δείξει πού θα τη βρείτε.",
        ],
      },
      tr: {
        title: "Stella onayınıza ihtiyaç duyduğunda kartlar ve derli toplu sonuçlar",
        summary: "Stella onayınıza ihtiyaç duyduğunda ödemek, göndermek, izin vermek veya devralmak için bir kart gösterir; yanıtlarındaki ürünler, uçuşlar, oteller ve rezervasyonlar derli toplu kartlar olarak görünür.",
        highlights: [
          { title: "Onayınız gerektiğinde bir kart", text: "Ödeme yapmadan, bir şey göndermeden ya da yalnızca sizin onaylamanız gereken bir şeyi yapmadan önce Stella sohbette bir kart gösterir. Ödeyin, gönderin, \"Yalnızca bu kez\" ya da \"Her zaman\" izin verin veya \"Devral\"ı seçip kendiniz yapın. E-postalar her zaman önce sorar ve yanıtladığınız bir kart tüm cihazlarınızda yanıtlanmış görünür." },
          { title: "Derli toplu kartlarda sonuçlar", text: "Bir yanıttaki ürünler, uçuşlar, oteller ve rezervasyonlar derli toplu kartlar olarak görünür; fiyat, saatler ve ayrıntılar bir bakışta görülür ve \"Satın al\", \"Rezervasyon\" veya \"Seç\" düğmesi de vardır." },
        ],
        more: [
          "Ayarlar'daki \"Sormadan izin verilenler\", Stella'ya \"Her zaman\" ile izin verdiğiniz her şeyi listeler ve istediğinizi kaldırabilirsiniz. Ödemeler her zaman sorar.",
          "Drive'ınızdaki şarkılar doğrudan sohbette çalar ve birini görüntüleyicide açtığınızda aynı yerden devam eder.",
          "Sohbetteki Görünüm önizlemeleri Stella'nın son yanıtıyla birlikte kalır.",
          "Mac'te Stella artık Erişilebilirlik iznini tekrar tekrar istemiyor.",
          "HTML Görünümleri ve Uygulamaları Drive'ınızdaki sesleri çalabilir.",
          "Güncellemeler Windows'ta da dahil olmak üzere daha güvenilir şekilde yükleniyor ve yeni kurulumlar Stella'da yaptığınız kendi değişikliklerinizi koruyor.",
          "Bir görevin kontrol listesini o ilerlerken görün. Stella sizin için bir göreve başladığında, üstteki \"Etkinlik\" kısa bir süre açılarak onu nerede bulacağınızı gösterir.",
        ],
      },
      ro: {
        title: "Carduri când Stella are nevoie de acordul tău, și rezultate ordonate",
        summary: "Când Stella are nevoie de acordul tău, îți arată un card ca să plătești, să trimiți, să permiți sau să preiei controlul, iar produsele, zborurile, hotelurile și rezervările din răspunsurile ei apar ca niște carduri ordonate.",
        highlights: [
          { title: "Un card când Stella are nevoie de acordul tău", text: "Înainte să plătească, să trimită sau să facă ceva ce doar tu ar trebui să aprobi, Stella îți arată un card în chat. Plătește, trimite, permite „Doar de data aceasta” sau „Mereu”, ori alege „Preia controlul” și fă-o tu. E-mailurile întreabă mereu înainte, iar un card la care ai răspuns apare ca răspuns pe toate dispozitivele tale." },
          { title: "Rezultate în carduri ordonate", text: "Produsele, zborurile, hotelurile și rezervările dintr-un răspuns apar ca niște carduri ordonate, cu prețul, orele și detaliile dintr-o privire și un buton „Cumpără”, „Rezervă” sau „Alege”." },
        ],
        more: [
          "În Setări, „Permis fără întrebare” arată tot ce i-ai permis Stellei cu „Mereu”, și poți elimina orice. Plățile întreabă mereu.",
          "Melodiile din Drive-ul tău se aud direct în chat, iar când deschizi una în vizualizator, continuă din același loc.",
          "Previzualizările Vizualizărilor dintr-un chat rămân lângă răspunsul final al Stellei.",
          "Pe Mac, Stella nu mai cere iar și iar permisiunea de Accesibilitate.",
          "Vizualizările și Aplicațiile HTML pot reda audio din Drive-ul tău.",
          "Actualizările se instalează mai sigur, inclusiv pe Windows, iar instalările noi îți păstrează propriile modificări aduse Stellei.",
          "Vezi lista de pași a unei sarcini cât timp rulează. Când Stella pornește o sarcină pentru tine, „Activitate” din partea de sus se deschide puțin ca să-ți arate unde o găsești.",
        ],
      },
      hu: {
        title: "Kártyák, amikor Stellának a jóváhagyásodra van szüksége, és rendezett találatok",
        summary: "Amikor Stellának a jóváhagyásodra van szüksége, kártyát mutat a fizetéshez, küldéshez, engedélyezéshez vagy átvételhez, a válaszaiban szereplő termékek, járatok, szállodák és foglalások pedig rendezett kártyákként jelennek meg.",
        highlights: [
          { title: "Kártya, amikor Stellának a jóváhagyásodra van szüksége", text: "Mielőtt fizetne, küldene valamit vagy olyasmit tenne, amit csak te hagyhatsz jóvá, Stella kártyát mutat a csevegésben. Fizess, küldd el, engedélyezd „Csak most az egyszer” vagy „Mindig”, vagy válaszd az „Átveszem” lehetőséget, és csináld meg magad. Az e-mailek mindig előbb kérdeznek, a megválaszolt kártya pedig minden eszközödön megválaszoltként látszik." },
          { title: "Találatok rendezett kártyákon", text: "A válaszban szereplő termékek, járatok, szállodák és foglalások rendezett kártyákként jelennek meg, az ár, az időpontok és a részletek egy pillantással láthatók, és van „Megveszem”, „Foglalás” vagy „Kiválaszt” gomb is." },
        ],
        more: [
          "A Beállításokban a „Kérdés nélkül engedélyezve” felsorol mindent, amit a „Mindig” választással megengedtél Stellának, és bármelyiket eltávolíthatod. A fizetések mindig kérdeznek.",
          "A Drive-od dalai közvetlenül a csevegésben szólnak, és ha megnyitsz egyet a megjelenítőben, ugyanonnan folytatódik.",
          "A csevegésben lévő Nézet-előnézetek Stella végső válaszánál maradnak.",
          "Macen Stella már nem kéri újra meg újra a Kisegítő lehetőségek engedélyt.",
          "A HTML-Nézetek és -Appok lejátszhatnak hangot a Drive-odból.",
          "A frissítések megbízhatóbban települnek, Windowson is, és az új telepítések megtartják a Stellán végzett saját módosításaidat.",
          "Kövesd egy feladat ellenőrzőlistáját futás közben. Amikor Stella elindít neked egy feladatot, a fenti „Tevékenység” rövid időre kinyílik, hogy megmutassa, hol találod.",
        ],
      },
      ar: {
        title: "بطاقات حين تحتاج Stella إلى موافقتك، ونتائج مرتّبة",
        summary: "حين تحتاج Stella إلى موافقتك تعرض بطاقة لتدفع أو ترسل أو تسمح أو تتولّى الأمر، وتظهر المنتجات والرحلات والفنادق والحجوزات في ردودها كبطاقات مرتّبة.",
        highlights: [
          { title: "بطاقة حين تحتاج Stella إلى موافقتك", text: "قبل أن تدفع أو ترسل أو تفعل شيئًا يجب أن توافق عليه أنت وحدك، تعرض Stella بطاقة في المحادثة. ادفع أو أرسل أو اسمح «هذه المرة فقط» أو «دائمًا»، أو اختر «تولَّ الأمر» وافعله بنفسك. رسائل البريد الإلكتروني تسأل دائمًا أولًا، والبطاقة التي أجبت عنها تظهر مُجابة على كل أجهزتك." },
          { title: "نتائج في بطاقات مرتّبة", text: "تظهر المنتجات والرحلات والفنادق والحجوزات في الرد كبطاقات مرتّبة، فيها السعر والمواعيد والتفاصيل بنظرة واحدة، وزر «شراء» أو «احجز» أو «اختيار»." },
        ],
        more: [
          "في الإعدادات، يعرض «مسموح دون سؤال» كل ما سمحت لـ Stella بفعله عبر «دائمًا»، ويمكنك إزالة أي منها. المدفوعات تسأل دائمًا.",
          "تُشغَّل الأغاني من Drive الخاص بك مباشرة في المحادثة، وحين تفتح إحداها في العارض تُكمل من الموضع نفسه.",
          "تبقى معاينات العروض في المحادثة مع ردّ Stella الأخير.",
          "على Mac، لم تعد Stella تطلب إذن تسهيلات الاستخدام مرة بعد مرة.",
          "يمكن لعروض HTML وتطبيقاتها تشغيل الصوت من Drive الخاص بك.",
          "صارت التحديثات تُثبَّت بشكل أكثر موثوقية، ومنها على Windows، وتحتفظ التثبيتات الجديدة بتعديلاتك الخاصة على Stella.",
          "شاهد قائمة خطوات المهمة أثناء تنفيذها. حين تبدأ Stella مهمة لك، يُفتح «النشاط» في الأعلى لحظة ليريك أين تجدها.",
        ],
      },
      hi: {
        title: "जब Stella को आपकी मंज़ूरी चाहिए तब कार्ड, और साफ़-सुथरे नतीजे",
        summary: "जब Stella को आपकी मंज़ूरी चाहिए, वह भुगतान करने, भेजने, अनुमति देने या कंट्रोल लेने के लिए एक कार्ड दिखाती है, और उसके जवाबों में प्रोडक्ट, फ़्लाइट, होटल और बुकिंग साफ़-सुथरे कार्ड के रूप में दिखते हैं।",
        highlights: [
          { title: "मंज़ूरी चाहिए तो एक कार्ड", text: "भुगतान करने, कुछ भेजने या ऐसा कुछ करने से पहले जिसे सिर्फ़ आपको मंज़ूर करना चाहिए, Stella चैट में एक कार्ड दिखाती है। भुगतान करें, भेजें, «सिर्फ़ इस बार» या «हमेशा» अनुमति दें, या «कंट्रोल लें» चुनकर खुद करें। ईमेल हमेशा पहले पूछते हैं, और जिस कार्ड का आपने जवाब दे दिया, वह आपके सभी डिवाइस पर जवाब दिया हुआ दिखता है।" },
          { title: "नतीजे साफ़-सुथरे कार्ड में", text: "जवाब में प्रोडक्ट, फ़्लाइट, होटल और बुकिंग साफ़-सुथरे कार्ड के रूप में दिखते हैं, जिनमें कीमत, समय और जानकारी एक नज़र में मिल जाती है, और «खरीदें», «बुक करें» या «चुनें» बटन भी होता है।" },
        ],
        more: [
          "सेटिंग्स में «बिना पूछे अनुमति» उन सब चीज़ों की सूची दिखाता है जिनकी आपने Stella को «हमेशा» से अनुमति दी है, और आप इनमें से कुछ भी हटा सकते हैं। भुगतान हमेशा पूछते हैं।",
          "आपके Drive के गाने सीधे चैट में चलते हैं, और व्यूअर में खोलने पर वहीं से आगे चलते हैं।",
          "चैट में व्यू के प्रीव्यू Stella के आख़िरी जवाब के साथ बने रहते हैं।",
          "Mac पर Stella अब बार-बार ऐक्सेसिबिलिटी की अनुमति नहीं माँगती।",
          "HTML व्यू और ऐप आपके Drive का ऑडियो चला सकते हैं।",
          "अपडेट अब ज़्यादा भरोसे से इंस्टॉल होते हैं, Windows पर भी, और नए इंस्टॉल में Stella में किए आपके अपने बदलाव बने रहते हैं।",
          "किसी कार्य की चेकलिस्ट उसके चलते-चलते देखें। जब Stella आपके लिए कोई कार्य शुरू करती है, तो ऊपर «गतिविधि» थोड़ी देर के लिए खुलकर दिखाती है कि उसे कहाँ ढूँढें।",
        ],
      },
      id: {
        title: "Kartu saat Stella perlu persetujuan Anda, dan hasil yang rapi",
        summary: "Saat Stella perlu persetujuan Anda, ia menampilkan kartu untuk membayar, mengirim, mengizinkan, atau mengambil alih, dan produk, penerbangan, hotel, serta pemesanan di balasannya tampil sebagai kartu yang rapi.",
        highlights: [
          { title: "Kartu saat Stella perlu persetujuan Anda", text: "Sebelum membayar, mengirim, atau melakukan sesuatu yang hanya boleh Anda setujui, Stella menampilkan kartu di obrolan. Bayar, kirim, izinkan \"Hanya kali ini\" atau \"Selalu\", atau pilih \"Ambil alih\" dan lakukan sendiri. Email selalu bertanya dulu, dan kartu yang sudah Anda jawab tampil sebagai terjawab di semua perangkat Anda." },
          { title: "Hasil dalam kartu yang rapi", text: "Produk, penerbangan, hotel, dan pemesanan dalam balasan tampil sebagai kartu yang rapi, dengan harga, waktu, dan detail sekilas pandang, serta tombol \"Beli\", \"Pesan\", atau \"Pilih\"." },
        ],
        more: [
          "Di Pengaturan, \"Diizinkan tanpa bertanya\" menampilkan semua yang Anda izinkan untuk Stella dengan \"Selalu\", dan Anda bisa menghapus apa saja. Pembayaran selalu bertanya.",
          "Lagu dari Drive Anda diputar langsung di obrolan, dan saat Anda membukanya di penampil, lagu berlanjut dari titik yang sama.",
          "Pratinjau Tampilan di obrolan tetap bersama balasan akhir Stella.",
          "Di Mac, Stella tidak lagi meminta izin Aksesibilitas berulang kali.",
          "Tampilan dan Aplikasi HTML bisa memutar audio dari Drive Anda.",
          "Pembaruan terpasang lebih andal, termasuk di Windows, dan pemasangan baru tetap menyimpan perubahan Anda sendiri pada Stella.",
          "Lihat daftar periksa tugas selagi berjalan. Saat Stella memulai tugas untuk Anda, \"Aktivitas\" di bagian atas terbuka sebentar untuk menunjukkan tempat menemukannya.",
        ],
      },
      vi: {
        title: "Thẻ khi Stella cần bạn đồng ý, và kết quả gọn gàng",
        summary: "Khi Stella cần bạn đồng ý, cô ấy hiện một thẻ để thanh toán, gửi, cho phép hoặc tiếp quản, và sản phẩm, chuyến bay, khách sạn, đặt chỗ trong câu trả lời hiện thành các thẻ gọn gàng.",
        highlights: [
          { title: "Một thẻ khi Stella cần bạn đồng ý", text: "Trước khi thanh toán, gửi đi hay làm việc gì mà chỉ bạn mới nên duyệt, Stella hiện một thẻ trong cuộc trò chuyện. Thanh toán, gửi, cho phép \"Chỉ lần này\" hoặc \"Luôn luôn\", hoặc chọn \"Tiếp quản\" để tự làm. Email luôn hỏi trước, và thẻ bạn đã trả lời sẽ hiện là đã trả lời trên mọi thiết bị của bạn." },
          { title: "Kết quả thành thẻ gọn gàng", text: "Sản phẩm, chuyến bay, khách sạn và đặt chỗ trong câu trả lời hiện thành các thẻ gọn gàng, thấy ngay giá, giờ và chi tiết, kèm nút \"Mua\", \"Đặt\" hoặc \"Chọn\"." },
        ],
        more: [
          "Trong Cài đặt, \"Cho phép không cần hỏi\" liệt kê mọi thứ bạn đã cho Stella làm bằng \"Luôn luôn\", và bạn có thể gỡ bất kỳ mục nào. Thanh toán luôn hỏi.",
          "Bài hát trong Drive của bạn phát ngay trong cuộc trò chuyện, và khi mở trong trình xem, bài sẽ phát tiếp từ đúng chỗ đó.",
          "Bản xem trước Chế độ xem trong cuộc trò chuyện ở cùng câu trả lời cuối của Stella.",
          "Trên Mac, Stella không còn hỏi đi hỏi lại quyền Trợ năng.",
          "Chế độ xem và Ứng dụng HTML có thể phát âm thanh từ Drive của bạn.",
          "Bản cập nhật cài đặt ổn định hơn, cả trên Windows, và bản cài mới giữ nguyên những thay đổi của riêng bạn với Stella.",
          "Xem danh sách việc của một tác vụ khi nó đang chạy. Khi Stella bắt đầu một tác vụ cho bạn, mục \"Hoạt động\" ở trên cùng sẽ mở ra một lát để chỉ cho bạn chỗ xem.",
        ],
      },
      th: {
        title: "การ์ดเมื่อ Stella ต้องการความยินยอมจากคุณ และผลลัพธ์ที่เป็นระเบียบ",
        summary: "เมื่อ Stella ต้องการความยินยอมจากคุณ เธอจะแสดงการ์ดให้จ่าย ส่ง อนุญาต หรือควบคุมเอง และสินค้า เที่ยวบิน โรงแรม และการจองในคำตอบของเธอจะแสดงเป็นการ์ดที่เป็นระเบียบ",
        highlights: [
          { title: "การ์ดเมื่อ Stella ต้องการความยินยอมจากคุณ", text: "ก่อนจะจ่ายเงิน ส่งอะไรออกไป หรือทำสิ่งที่คุณควรอนุมัติเอง Stella จะแสดงการ์ดในแชต คุณจ่าย ส่ง อนุญาต \"เฉพาะครั้งนี้\" หรือ \"ทุกครั้ง\" หรือเลือก \"ควบคุมเอง\" เพื่อทำด้วยตัวเองได้ อีเมลจะถามก่อนเสมอ และการ์ดที่คุณตอบแล้วจะแสดงว่าตอบแล้วในทุกอุปกรณ์ของคุณ" },
          { title: "ผลลัพธ์เป็นการ์ดที่เป็นระเบียบ", text: "สินค้า เที่ยวบิน โรงแรม และการจองในคำตอบจะแสดงเป็นการ์ดที่เป็นระเบียบ เห็นราคา เวลา และรายละเอียดได้ในแวบเดียว พร้อมปุ่ม \"ซื้อ\" \"จอง\" หรือ \"เลือก\"" },
        ],
        more: [
          "ในการตั้งค่า \"อนุญาตโดยไม่ต้องถาม\" จะแสดงทุกอย่างที่คุณอนุญาตให้ Stella ทำด้วย \"ทุกครั้ง\" และคุณลบรายการใดก็ได้ การจ่ายเงินจะถามทุกครั้ง",
          "เพลงจาก Drive ของคุณเล่นในแชตได้ทันที และเมื่อเปิดในตัวดู เพลงจะเล่นต่อจากจุดเดิม",
          "ตัวอย่างมุมมองในแชตจะอยู่คู่กับคำตอบสุดท้ายของ Stella",
          "บน Mac Stella ไม่ขอสิทธิ์การช่วยการเข้าถึงซ้ำแล้วซ้ำอีกอีกต่อไป",
          "มุมมองและแอป HTML เล่นเสียงจาก Drive ของคุณได้",
          "การอัปเดตติดตั้งได้เสถียรขึ้น รวมถึงบน Windows และการติดตั้งใหม่ยังคงการเปลี่ยนแปลงที่คุณทำกับ Stella ไว้",
          "ดูเช็กลิสต์ของงานระหว่างที่กำลังทำ เมื่อ Stella เริ่มงานให้คุณ \"กิจกรรม\" ด้านบนจะเปิดขึ้นครู่หนึ่งเพื่อบอกว่าดูได้ที่ไหน",
        ],
      },
      he: {
        title: "כרטיסים כש-Stella צריכה את האישור שלך, ותוצאות מסודרות",
        summary: "כש-Stella צריכה את האישור שלך, היא מציגה כרטיס כדי לשלם, לשלוח, לאשר או להשתלט, ומוצרים, טיסות, מלונות והזמנות בתשובות שלה מוצגים ככרטיסים מסודרים.",
        highlights: [
          { title: "כרטיס כש-Stella צריכה את האישור שלך", text: "לפני שהיא משלמת, שולחת או עושה משהו שרק אתה אמור לאשר, Stella מציגה כרטיס בצ׳אט. אפשר לשלם, לשלוח, לאשר \"רק הפעם\" או \"תמיד\", או לבחור \"השתלטות\" ולעשות את זה בעצמך. מיילים תמיד שואלים קודם, וכרטיס שענית עליו מוצג כנענה בכל המכשירים שלך." },
          { title: "תוצאות בכרטיסים מסודרים", text: "מוצרים, טיסות, מלונות והזמנות בתשובה מוצגים ככרטיסים מסודרים, עם מחיר, שעות ופרטים במבט אחד, וכפתור \"קנייה\", \"הזמנה\" או \"בחירה\"." },
        ],
        more: [
          "בהגדרות, \"מותר בלי לשאול\" מציג את כל מה שאישרת ל-Stella עם \"תמיד\", ואפשר להסיר כל פריט. תשלומים תמיד שואלים.",
          "שירים מה-Drive שלך מתנגנים ישר בצ׳אט, וכשפותחים שיר במציג הוא ממשיך מאותה נקודה.",
          "תצוגות מקדימות של תצוגות בצ׳אט נשארות עם התשובה הסופית של Stella.",
          "ב-Mac, Stella כבר לא מבקשת שוב ושוב הרשאת נגישות.",
          "תצוגות ואפליקציות HTML יכולות לנגן אודיו מה-Drive שלך.",
          "עדכונים מותקנים בצורה אמינה יותר, גם ב-Windows, והתקנות חדשות שומרות על השינויים שעשית בעצמך ב-Stella.",
          "אפשר לראות את רשימת השלבים של משימה בזמן שהיא רצה. כש-Stella מתחילה משימה בשבילך, \"פעילות\" למעלה נפתחת לרגע כדי להראות לך איפה למצוא אותה.",
        ],
      },
    },
  },
  {
    date: "2026-12-11",
    release: 105,
    at: "2026-12-12T00:30:37.747Z",
    title: "Updates that just arrive, and Music on a tap",
    summary: "Updates now arrive ready to run and often switch in without a restart, and Music starts with a tap and fades from song to song.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Updates in a second", text: "Updates arrive as a finished app, with nothing to install or build on your computer. Updates that only change what you see switch into the open window; the rest restart in about a second." },
      { title: "Music starts with a tap", text: "Tap a genre and it plays, with the controls staying in place. Each song fades into the next, Previous song takes you back, and in a narrow window your Library opens from the right." },
    ],
    more: [
      "Apps and files Stella opens for you keep running even if she closes unexpectedly, so you don't lose unsaved work in them.",
      "When you ask Stella for the same thing on several days, she offers to do it for you on a schedule. With Always-on Stella on, she sets it up herself.",
      "HTML Views in a chat always show a real preview of the page.",
      "Stella now starts the same way on Windows, Mac and Linux, so if an update misbehaves she goes back to the last good version by herself everywhere.",
      "HTML pages you open in Stella load only their own files and the public internet, nothing else from your computer or home network.",
      "A View or App someone shares with you can't see your Drive.",
      "A View or App from a shared link runs only after you press Run.",
      "Stella can delete Views and Apps for you. They go to Recently deleted, where you can restore them.",
      "Views with animations use far less power, also after you close them.",
      "Apps that come with Stella never delete your files for good without asking. Files go to your computer's Trash.",
      "Drive files you use in any app stay on your computer, and files an earlier version moved online-only by mistake come back.",
      "On Linux, an update that needs a restart goes in by itself while you're away, instead of waiting for you to press Update.",
      "Stella draws faster and uses less memory while idle.",
      "The Stella animation at the top of the window no longer blinks while she works.",
    ],
    translations: {
      es: {
        title: "Actualizaciones que simplemente llegan, y Música con un toque",
        summary: "Las actualizaciones ahora llegan listas para usar y a menudo entran sin reiniciar, y Música empieza con un toque y funde una canción con la siguiente.",
        highlights: [
          { title: "Actualizaciones en un segundo", text: "Las actualizaciones llegan como una app terminada, sin nada que instalar ni compilar en tu ordenador. Las que solo cambian lo que ves entran en la ventana abierta; las demás reinician en un segundo." },
          { title: "Música empieza con un toque", text: "Toca un género y empieza a sonar, con los controles siempre en su sitio. Cada canción se funde con la siguiente, «Canción anterior» te lleva atrás y, en una ventana estrecha, tu Biblioteca se abre desde la derecha." },
        ],
        more: [
          "Las apps y archivos que Stella abre por ti siguen funcionando aunque ella se cierre de forma inesperada, así que no pierdes el trabajo sin guardar.",
          "Cuando le pides a Stella lo mismo varios días, te ofrece hacerlo por ti de forma programada. Con Always-on Stella activado, lo configura ella misma.",
          "Las Vistas HTML en un chat siempre muestran una vista previa real de la página.",
          "Stella ahora se inicia igual en Windows, Mac y Linux, así que si una actualización falla, vuelve sola a la última versión que funcionaba en todos ellos.",
          "Las páginas HTML que abres en Stella cargan solo sus propios archivos e internet, nada más de tu ordenador ni de tu red de casa.",
          "Una Vista o App que alguien comparte contigo no puede ver tu Drive.",
          "Una Vista o App de un enlace compartido solo se ejecuta después de que pulses «Ejecutar».",
          "Stella puede eliminar Vistas y Apps por ti. Van a «Eliminados recientemente», donde puedes restaurarlas.",
          "Las Vistas con animaciones gastan mucha menos energía, también después de cerrarlas.",
          "Las apps que vienen con Stella nunca borran tus archivos para siempre sin preguntar. Los archivos van a la Papelera de tu ordenador.",
          "Los archivos de Drive que usas en cualquier app se quedan en tu ordenador, y los que una versión anterior dejó solo en línea por error vuelven.",
          "En Linux, una actualización que necesita reiniciar se aplica sola mientras no estás, en lugar de esperar a que pulses «Actualizar».",
          "Stella dibuja más rápido y usa menos memoria en reposo.",
          "La animación de Stella en la parte superior de la ventana ya no parpadea mientras trabaja.",
        ],
      },
      fr: {
        title: "Des mises à jour qui arrivent toutes seules, et Musique d'un geste",
        summary: "Les mises à jour arrivent prêtes à l'emploi et s'installent souvent sans redémarrage, et Musique démarre d'un geste et enchaîne les morceaux en fondu.",
        highlights: [
          { title: "Des mises à jour en une seconde", text: "Les mises à jour arrivent sous forme d'app terminée, sans rien à installer ni à compiler sur votre ordinateur. Celles qui ne changent que l'affichage s'installent dans la fenêtre ouverte ; les autres redémarrent en une seconde environ." },
          { title: "Musique démarre d'un geste", text: "Touchez un genre et la lecture commence, avec les commandes qui restent en place. Chaque morceau s'enchaîne en fondu avec le suivant, « Morceau précédent » vous ramène en arrière et, dans une fenêtre étroite, votre Bibliothèque s'ouvre depuis la droite." },
        ],
        more: [
          "Les apps et fichiers que Stella ouvre pour vous continuent de tourner même si elle se ferme de façon inattendue, pour que vous ne perdiez pas votre travail non enregistré.",
          "Quand vous demandez la même chose à Stella plusieurs jours, elle propose de le faire pour vous à heure fixe. Avec Always-on Stella activé, elle le met en place elle-même.",
          "Les Vues HTML dans une discussion affichent toujours un vrai aperçu de la page.",
          "Stella démarre désormais de la même façon sous Windows, Mac et Linux : si une mise à jour pose problème, elle revient d'elle-même à la dernière version qui fonctionnait, partout.",
          "Les pages HTML que vous ouvrez dans Stella ne chargent que leurs propres fichiers et l'internet public, rien d'autre de votre ordinateur ou de votre réseau domestique.",
          "Une Vue ou une App qu'on vous partage ne peut pas voir votre Drive.",
          "Une Vue ou une App venant d'un lien partagé ne se lance qu'après avoir appuyé sur « Lancer ».",
          "Stella peut supprimer des Vues et des Apps pour vous. Elles vont dans « Récemment supprimés », d'où vous pouvez les restaurer.",
          "Les Vues animées consomment beaucoup moins d'énergie, y compris après les avoir fermées.",
          "Les apps fournies avec Stella ne suppriment jamais vos fichiers définitivement sans demander. Les fichiers vont dans la Corbeille de votre ordinateur.",
          "Les fichiers Drive que vous utilisez dans n'importe quelle app restent sur votre ordinateur, et ceux qu'une version précédente avait laissés en ligne uniquement par erreur reviennent.",
          "Sous Linux, une mise à jour qui demande un redémarrage s'installe toute seule pendant votre absence, au lieu d'attendre que vous appuyiez sur « Mettre à jour ».",
          "Stella s'affiche plus vite et utilise moins de mémoire au repos.",
          "L'animation de Stella en haut de la fenêtre ne clignote plus pendant qu'elle travaille.",
        ],
      },
      de: {
        title: "Updates, die einfach ankommen, und Musik auf einen Tipp",
        summary: "Updates kommen jetzt fertig an und gehen oft ohne Neustart rein, und Musik startet mit einem Tipp und blendet von Song zu Song über.",
        highlights: [
          { title: "Updates in einer Sekunde", text: "Updates kommen als fertige App an, ohne dass auf deinem Computer etwas installiert oder gebaut werden muss. Updates, die nur ändern, was du siehst, gehen ins offene Fenster; alle anderen starten in etwa einer Sekunde neu." },
          { title: "Musik startet mit einem Tipp", text: "Tippe auf ein Genre, und es spielt, die Steuerung bleibt an ihrem Platz. Jeder Song blendet in den nächsten über, „Vorheriger Song“ bringt dich zurück, und in einem schmalen Fenster öffnet sich deine Mediathek von rechts." },
        ],
        more: [
          "Apps und Dateien, die Stella für dich öffnet, laufen weiter, auch wenn sie unerwartet schließt, damit du nichts Ungespeichertes verlierst.",
          "Wenn du Stella an mehreren Tagen um dasselbe bittest, bietet sie an, es nach Zeitplan für dich zu erledigen. Ist Always-on Stella an, richtet sie es selbst ein.",
          "HTML-Ansichten im Chat zeigen immer eine echte Vorschau der Seite.",
          "Stella startet jetzt unter Windows, Mac und Linux auf dieselbe Weise, sodass sie überall von selbst zur letzten funktionierenden Version zurückkehrt, wenn ein Update Probleme macht.",
          "HTML-Seiten, die du in Stella öffnest, laden nur ihre eigenen Dateien und das öffentliche Internet, sonst nichts von deinem Computer oder Heimnetz.",
          "Eine Ansicht oder App, die jemand mit dir teilt, kann dein Drive nicht sehen.",
          "Eine Ansicht oder App aus einem geteilten Link läuft erst, nachdem du „Ausführen“ drückst.",
          "Stella kann Ansichten und Apps für dich löschen. Sie landen in „Zuletzt gelöscht“, wo du sie wiederherstellen kannst.",
          "Ansichten mit Animationen brauchen viel weniger Strom, auch nachdem du sie geschlossen hast.",
          "Apps, die mit Stella kommen, löschen deine Dateien nie endgültig, ohne zu fragen. Dateien kommen in den Papierkorb deines Computers.",
          "Drive-Dateien, die du in irgendeiner App nutzt, bleiben auf deinem Computer, und Dateien, die eine frühere Version versehentlich nur online gelassen hat, kommen zurück.",
          "Unter Linux geht ein Update, das einen Neustart braucht, von selbst rein, während du weg bist, statt zu warten, bis du „Update“ drückst.",
          "Stella zeichnet schneller und braucht im Leerlauf weniger Speicher.",
          "Stellas Animation oben im Fenster blinkt nicht mehr, während sie arbeitet.",
        ],
      },
      it: {
        title: "Aggiornamenti che arrivano e basta, e Musica con un tocco",
        summary: "Gli aggiornamenti ora arrivano pronti e spesso entrano senza riavvio, e Musica parte con un tocco e sfuma da una canzone all'altra.",
        highlights: [
          { title: "Aggiornamenti in un secondo", text: "Gli aggiornamenti arrivano come un'app finita, senza niente da installare o compilare sul tuo computer. Quelli che cambiano solo ciò che vedi entrano nella finestra aperta; gli altri riavviano in circa un secondo." },
          { title: "Musica parte con un tocco", text: "Tocca un genere e parte, con i controlli sempre al loro posto. Ogni canzone sfuma nella successiva, «Canzone precedente» ti riporta indietro e, in una finestra stretta, la tua Libreria si apre da destra." },
        ],
        more: [
          "Le app e i file che Stella apre per te continuano a funzionare anche se lei si chiude all'improvviso, così non perdi il lavoro non salvato.",
          "Quando chiedi a Stella la stessa cosa in più giorni, si offre di farla per te in modo programmato. Con Always-on Stella attivo, la imposta da sola.",
          "Le Viste HTML in una chat mostrano sempre un'anteprima reale della pagina.",
          "Stella ora si avvia allo stesso modo su Windows, Mac e Linux, quindi se un aggiornamento dà problemi torna da sola all'ultima versione che funzionava, ovunque.",
          "Le pagine HTML che apri in Stella caricano solo i propri file e internet, nient'altro dal tuo computer o dalla rete di casa.",
          "Una Vista o un'App che qualcuno condivide con te non può vedere il tuo Drive.",
          "Una Vista o un'App da un link condiviso parte solo dopo che premi «Esegui».",
          "Stella può eliminare Viste e App per te. Finiscono in «Eliminati di recente», da dove puoi ripristinarle.",
          "Le Viste con animazioni consumano molta meno energia, anche dopo che le hai chiuse.",
          "Le app incluse in Stella non eliminano mai i tuoi file per sempre senza chiedere. I file vanno nel Cestino del tuo computer.",
          "I file di Drive che usi in qualsiasi app restano sul tuo computer, e quelli che una versione precedente aveva lasciato solo online per errore tornano.",
          "Su Linux, un aggiornamento che richiede un riavvio si installa da solo mentre non ci sei, invece di aspettare che premi «Aggiorna».",
          "Stella disegna più velocemente e usa meno memoria quando è inattiva.",
          "L'animazione di Stella in cima alla finestra non lampeggia più mentre lavora.",
        ],
      },
      pt: {
        title: "Atualizações que simplesmente chegam, e Música com um toque",
        summary: "As atualizações agora chegam prontas e muitas vezes entram sem reiniciar, e Música começa com um toque e passa de uma música para a outra em transição suave.",
        highlights: [
          { title: "Atualizações em um segundo", text: "As atualizações chegam como um app pronto, sem nada para instalar ou montar no seu computador. As que só mudam o que você vê entram na janela aberta; as outras reiniciam em cerca de um segundo." },
          { title: "Música começa com um toque", text: "Toque em um gênero e ele começa a tocar, com os controles sempre no lugar. Cada música se funde com a próxima, «Música anterior» leva você de volta e, numa janela estreita, sua Biblioteca abre pela direita." },
        ],
        more: [
          "Apps e arquivos que a Stella abre para você continuam rodando mesmo se ela fechar de repente, então você não perde trabalho não salvo.",
          "Quando você pede a mesma coisa à Stella em vários dias, ela se oferece para fazer isso por você numa programação. Com o Always-on Stella ativado, ela mesma configura.",
          "Visualizações HTML num chat sempre mostram uma prévia real da página.",
          "A Stella agora inicia do mesmo jeito no Windows, Mac e Linux, então se uma atualização der problema, ela volta sozinha para a última versão que funcionava, em todos.",
          "Páginas HTML que você abre na Stella carregam só os próprios arquivos e a internet pública, nada mais do seu computador ou da sua rede de casa.",
          "Uma Visualização ou App que alguém compartilha com você não consegue ver o seu Drive.",
          "Uma Visualização ou App de um link compartilhado só roda depois que você toca em «Executar».",
          "A Stella pode apagar Visualizações e Apps para você. Eles vão para «Apagados recentemente», onde você pode restaurá-los.",
          "Visualizações com animações gastam muito menos energia, também depois que você as fecha.",
          "Os apps que vêm com a Stella nunca apagam seus arquivos para sempre sem perguntar. Os arquivos vão para a Lixeira do seu computador.",
          "Arquivos do Drive que você usa em qualquer app ficam no seu computador, e os que uma versão anterior deixou só online por engano voltam.",
          "No Linux, uma atualização que precisa reiniciar entra sozinha enquanto você está fora, em vez de esperar você tocar em «Atualizar».",
          "A Stella desenha mais rápido e usa menos memória quando está parada.",
          "A animação da Stella no topo da janela não pisca mais enquanto ela trabalha.",
        ],
      },
      nl: {
        title: "Updates die gewoon binnenkomen, en Muziek met één tik",
        summary: "Updates komen nu kant-en-klaar binnen en gaan vaak zonder herstart in, en Muziek start met één tik en laat elk nummer in het volgende overvloeien.",
        highlights: [
          { title: "Updates in een seconde", text: "Updates komen binnen als een kant-en-klare app, zonder dat er iets op je computer geïnstalleerd of gebouwd hoeft te worden. Updates die alleen veranderen wat je ziet, gaan in het open venster; de rest herstart in ongeveer een seconde." },
          { title: "Muziek start met één tik", text: "Tik op een genre en het speelt, met de bediening die op zijn plek blijft. Elk nummer vloeit over in het volgende, 'Vorig nummer' brengt je terug, en in een smal venster opent je Bibliotheek vanaf rechts." },
        ],
        more: [
          "Apps en bestanden die Stella voor je opent, blijven draaien, ook als ze onverwacht sluit, zodat je geen niet-opgeslagen werk kwijtraakt.",
          "Vraag je Stella op meerdere dagen om hetzelfde, dan biedt ze aan het volgens een schema voor je te doen. Met Always-on Stella aan regelt ze het zelf.",
          "HTML-Weergaven in een chat tonen altijd een echte voorvertoning van de pagina.",
          "Stella start nu op dezelfde manier op Windows, Mac en Linux, dus als een update misgaat, gaat ze overal vanzelf terug naar de laatste goede versie.",
          "HTML-pagina's die je in Stella opent, laden alleen hun eigen bestanden en het openbare internet, verder niets van je computer of thuisnetwerk.",
          "Een Weergave of App die iemand met je deelt, kan je Drive niet zien.",
          "Een Weergave of App uit een gedeelde link draait pas nadat je op 'Uitvoeren' drukt.",
          "Stella kan Weergaven en Apps voor je verwijderen. Ze gaan naar 'Onlangs verwijderd', waar je ze kunt terugzetten.",
          "Weergaven met animaties gebruiken veel minder stroom, ook nadat je ze sluit.",
          "Apps die bij Stella horen, verwijderen je bestanden nooit definitief zonder te vragen. Bestanden gaan naar de Prullenmand van je computer.",
          "Drive-bestanden die je in welke app dan ook gebruikt, blijven op je computer, en bestanden die een eerdere versie per ongeluk alleen online liet, komen terug.",
          "Op Linux gaat een update die een herstart nodig heeft vanzelf in terwijl je weg bent, in plaats van te wachten tot je op 'Bijwerken' drukt.",
          "Stella tekent sneller en gebruikt minder geheugen in rust.",
          "Stella's animatie bovenaan het venster knippert niet meer terwijl ze werkt.",
        ],
      },
      ru: {
        title: "Обновления, которые просто приходят, и Музыка одним касанием",
        summary: "Обновления теперь приходят готовыми и часто встают без перезапуска, а Музыка включается одним касанием и плавно переходит от песни к песне.",
        highlights: [
          { title: "Обновление за секунду", text: "Обновления приходят готовым приложением, на вашем компьютере ничего не нужно устанавливать или собирать. Те, что меняют только то, что вы видите, встают прямо в открытое окно; остальные перезапускаются примерно за секунду." },
          { title: "Музыка одним касанием", text: "Коснитесь жанра, и он заиграет, а кнопки управления остаются на месте. Каждая песня плавно перетекает в следующую, «Предыдущая песня» возвращает назад, а в узком окне Медиатека открывается справа." },
        ],
        more: [
          "Приложения и файлы, которые Stella открывает для вас, продолжают работать, даже если она неожиданно закроется, и несохранённая работа в них не пропадёт.",
          "Когда вы несколько дней просите Stella об одном и том же, она предлагает делать это за вас по расписанию. Если включён Always-on Stella, она настраивает это сама.",
          "HTML-Представления в чате всегда показывают настоящий предпросмотр страницы.",
          "Stella теперь запускается одинаково в Windows, Mac и Linux, поэтому если обновление работает плохо, она везде сама возвращается к последней рабочей версии.",
          "HTML-страницы, которые вы открываете в Stella, загружают только свои файлы и открытый интернет, и ничего больше с вашего компьютера или домашней сети.",
          "Представление или Приложение, которым с вами поделились, не видит ваш Drive.",
          "Представление или Приложение по общей ссылке запускается только после того, как вы нажмёте «Запустить».",
          "Stella может удалять Представления и Приложения за вас. Они попадают в «Недавно удалённые», откуда их можно восстановить.",
          "Представления с анимацией тратят гораздо меньше энергии, в том числе после того, как вы их закрыли.",
          "Приложения, которые идут со Stella, никогда не удаляют ваши файлы навсегда без вопроса. Файлы попадают в Корзину вашего компьютера.",
          "Файлы Drive, которые вы используете в любом приложении, остаются на компьютере, а файлы, которые прошлая версия по ошибке оставила только в облаке, возвращаются.",
          "В Linux обновление, которому нужен перезапуск, ставится само, пока вас нет, а не ждёт, пока вы нажмёте «Обновить».",
          "Stella рисует быстрее и тратит меньше памяти в простое.",
          "Анимация Stella вверху окна больше не мигает, пока она работает.",
        ],
      },
      ja: {
        title: "届くだけのアップデートと、タップで始まるミュージック",
        summary: "アップデートはすぐ使える状態で届き、多くは再起動なしで切り替わります。ミュージックはタップで始まり、曲から曲へなめらかにつながります。",
        highlights: [
          { title: "1 秒でアップデート", text: "アップデートは完成したアプリとして届き、コンピュータ上でインストールやビルドをする必要はありません。見た目だけが変わるアップデートは開いているウインドウにそのまま入り、それ以外は約 1 秒で再起動します。" },
          { title: "ミュージックはタップで始まります", text: "ジャンルをタップすると再生が始まり、操作ボタンはその場に残ります。曲は次の曲へなめらかにつながり、「前の曲」で戻れます。幅の狭いウインドウでは、ライブラリが右から開きます。" },
        ],
        more: [
          "Stella が開いたアプリやファイルは、Stella が突然閉じても動き続けるので、保存前の作業が失われません。",
          "何日かにわたって同じことを頼むと、Stella がそれを定期的に代わりにやることを提案します。Always-on Stella がオンなら、自分で設定します。",
          "チャット内の HTML ビューには、いつもページの実際のプレビューが表示されます。",
          "Stella は Windows、Mac、Linux で同じ方法で起動するようになり、アップデートに問題があればどの環境でも自動で最後に正常だったバージョンに戻ります。",
          "Stella で開く HTML ページは、自分のファイルと公開インターネットだけを読み込み、コンピュータやホームネットワークの他のものには触れません。",
          "誰かが共有したビューやアプリから、あなたの Drive は見えません。",
          "共有リンクから届いたビューやアプリは、「実行」を押すまで動きません。",
          "Stella がビューやアプリを削除できるようになりました。削除したものは「最近削除した項目」に入り、そこから復元できます。",
          "アニメーションのあるビューの消費電力が大幅に減り、閉じた後も同様です。",
          "Stella に付属するアプリは、確認なしにファイルを完全に削除しません。ファイルはコンピュータのゴミ箱に入ります。",
          "どのアプリで使った Drive のファイルもコンピュータに残り、以前のバージョンが誤ってオンラインのみにしたファイルは戻ってきます。",
          "Linux では、再起動が必要なアップデートが、「アップデート」を押すのを待たずに、席を外している間に自動で適用されます。",
          "Stella の描画が速くなり、待機中のメモリ使用量が減りました。",
          "ウインドウ上部の Stella のアニメーションが、作業中に点滅しなくなりました。",
        ],
      },
      "zh-Hans": {
        title: "更新自己就到，音乐一点就放",
        summary: "更新现在到达即可使用，很多无需重启就能换上；音乐一点就开始播放，歌曲之间平滑过渡。",
        highlights: [
          { title: "一秒完成更新", text: "更新以完整的应用送达，你的电脑上不用安装或构建任何东西。只改变界面的更新直接换进打开的窗口，其余的大约一秒就能重启完成。" },
          { title: "音乐一点就放", text: "点一个风格就开始播放，控制按钮一直留在原处。每首歌都会平滑过渡到下一首，“上一首”可以往回听；窗口较窄时，资料库从右侧打开。" },
        ],
        more: [
          "Stella 替你打开的应用和文件，即使她意外关闭也会继续运行，未保存的内容不会丢失。",
          "当你在好几天里都让 Stella 做同一件事时，她会提出按计划替你去做。打开 Always-on Stella 后，她会自己设置好。",
          "聊天里的 HTML 视图总会显示页面的真实预览。",
          "Stella 现在在 Windows、Mac 和 Linux 上以同样的方式启动，所以更新出问题时，她在哪里都会自己退回上一个正常的版本。",
          "在 Stella 里打开的 HTML 页面只加载它自己的文件和公共互联网，不会碰你电脑或家庭网络上的其他内容。",
          "别人分享给你的视图或应用看不到你的 Drive。",
          "来自分享链接的视图或应用，只有在你按下“运行”后才会运行。",
          "Stella 现在可以替你删除视图和应用。它们会进入“最近删除”，可以从那里恢复。",
          "带动画的视图耗电大大减少，关掉之后也一样。",
          "Stella 自带的应用绝不会不经询问就永久删除你的文件，文件会进入电脑的废纸篓。",
          "你在任何应用里用过的 Drive 文件都会留在电脑上，之前版本误设为仅在线的文件也会回来。",
          "在 Linux 上，需要重启的更新会在你离开时自动完成，不再等你按“更新”。",
          "Stella 绘制更快，空闲时占用的内存更少。",
          "窗口顶部的 Stella 动画在她工作时不再闪烁。",
        ],
      },
      "zh-Hant": {
        title: "更新自己就到，音樂一點就放",
        summary: "更新現在送達即可使用，很多不必重新啟動就能換上；音樂一點就開始播放，歌曲之間平順銜接。",
        highlights: [
          { title: "一秒完成更新", text: "更新以完整的應用程式送達，你的電腦上不必安裝或建置任何東西。只改變介面的更新直接換進開啟的視窗，其餘的大約一秒就能重新啟動完成。" },
          { title: "音樂一點就放", text: "點一個風格就開始播放，控制按鈕一直留在原處。每首歌都會平順銜接下一首，「上一首」可以往回聽；視窗較窄時，資料庫從右側開啟。" },
        ],
        more: [
          "Stella 替你開啟的應用程式和檔案，即使她意外關閉也會繼續執行，未儲存的內容不會遺失。",
          "當你在好幾天裡都請 Stella 做同一件事時，她會提議依排程替你去做。開啟 Always-on Stella 後，她會自己設定好。",
          "聊天裡的 HTML 檢視一定會顯示頁面的真實預覽。",
          "Stella 現在在 Windows、Mac 和 Linux 上以同樣的方式啟動，所以更新出問題時，她在哪裡都會自己退回上一個正常的版本。",
          "在 Stella 裡開啟的 HTML 頁面只載入它自己的檔案和公開網際網路，不會碰你電腦或家用網路上的其他內容。",
          "別人分享給你的檢視或應用程式看不到你的 Drive。",
          "來自分享連結的檢視或應用程式，只有在你按下「執行」後才會執行。",
          "Stella 現在可以替你刪除檢視和應用程式。它們會進入「最近刪除」，可以從那裡復原。",
          "有動畫的檢視耗電大幅減少，關閉之後也一樣。",
          "Stella 內建的應用程式絕不會未經詢問就永久刪除你的檔案，檔案會進入電腦的垃圾桶。",
          "你在任何應用程式裡用過的 Drive 檔案都會留在電腦上，先前版本誤設為僅限線上的檔案也會回來。",
          "在 Linux 上，需要重新啟動的更新會在你離開時自動完成，不再等你按「更新」。",
          "Stella 繪製更快，閒置時佔用的記憶體更少。",
          "視窗頂端的 Stella 動畫在她工作時不再閃爍。",
        ],
      },
      ko: {
        title: "그냥 도착하는 업데이트, 탭 한 번으로 시작하는 음악",
        summary: "업데이트가 이제 바로 쓸 수 있는 상태로 도착하고 대부분 다시 시작 없이 바뀌며, 음악은 탭 한 번으로 시작해 곡과 곡이 자연스럽게 이어집니다.",
        highlights: [
          { title: "1초 만에 업데이트", text: "업데이트가 완성된 앱으로 도착해 컴퓨터에서 설치하거나 빌드할 것이 없습니다. 화면만 바뀌는 업데이트는 열린 창에 바로 들어가고, 나머지는 1초 정도면 다시 시작됩니다." },
          { title: "탭 한 번으로 시작하는 음악", text: "장르를 탭하면 바로 재생되고, 조작 버튼은 그 자리에 그대로 있습니다. 곡은 다음 곡으로 자연스럽게 이어지고, '이전 곡'으로 돌아갈 수 있으며, 좁은 창에서는 보관함이 오른쪽에서 열립니다." },
        ],
        more: [
          "Stella가 열어 준 앱과 파일은 Stella가 갑자기 닫혀도 계속 실행되어, 저장하지 않은 작업을 잃지 않습니다.",
          "여러 날에 걸쳐 같은 일을 부탁하면 Stella가 일정에 맞춰 대신 해 주겠다고 제안합니다. Always-on Stella가 켜져 있으면 직접 설정합니다.",
          "채팅 속 HTML 뷰에 이제 항상 페이지의 실제 미리보기가 보입니다.",
          "Stella가 이제 Windows, Mac, Linux에서 같은 방식으로 시작하므로, 업데이트에 문제가 있으면 어디서든 마지막으로 잘 되던 버전으로 스스로 돌아갑니다.",
          "Stella에서 여는 HTML 페이지는 자기 파일과 공개 인터넷만 불러오고, 컴퓨터나 집 네트워크의 다른 것은 건드리지 않습니다.",
          "다른 사람이 공유한 뷰나 앱은 내 Drive를 볼 수 없습니다.",
          "공유 링크로 받은 뷰나 앱은 '실행'을 눌러야만 실행됩니다.",
          "Stella가 뷰와 앱을 대신 삭제할 수 있습니다. 삭제한 항목은 '최근 삭제된 항목'으로 가며 거기서 복원할 수 있습니다.",
          "애니메이션이 있는 뷰가 전력을 훨씬 적게 쓰며, 닫은 뒤에도 마찬가지입니다.",
          "Stella에 포함된 앱은 묻지 않고 파일을 영구 삭제하지 않습니다. 파일은 컴퓨터의 휴지통으로 갑니다.",
          "어떤 앱에서든 사용하는 Drive 파일은 컴퓨터에 남고, 이전 버전이 실수로 온라인 전용으로 바꾼 파일은 다시 내려옵니다.",
          "Linux에서 다시 시작이 필요한 업데이트가 '업데이트'를 누를 때까지 기다리지 않고, 자리를 비운 사이에 알아서 적용됩니다.",
          "Stella의 화면 그리기가 빨라지고 대기 중 메모리를 덜 씁니다.",
          "창 위쪽의 Stella 애니메이션이 작업 중에 더 이상 깜빡이지 않습니다.",
        ],
      },
      pl: {
        title: "Aktualizacje, które po prostu przychodzą, i Muzyka jednym dotknięciem",
        summary: "Aktualizacje przychodzą teraz gotowe i często wchodzą bez ponownego uruchamiania, a Muzyka startuje jednym dotknięciem i płynnie przechodzi z utworu w utwór.",
        highlights: [
          { title: "Aktualizacje w sekundę", text: "Aktualizacje przychodzą jako gotowa aplikacja, bez niczego do instalowania czy budowania na twoim komputerze. Te, które zmieniają tylko to, co widzisz, wchodzą do otwartego okna; reszta uruchamia się ponownie w około sekundę." },
          { title: "Muzyka jednym dotknięciem", text: "Dotknij gatunku i zaczyna grać, a sterowanie zostaje na swoim miejscu. Każdy utwór płynnie przechodzi w następny, „Poprzedni utwór” cofa cię wstecz, a w wąskim oknie twoja Biblioteka otwiera się z prawej." },
        ],
        more: [
          "Aplikacje i pliki, które Stella dla ciebie otwiera, działają dalej, nawet gdy ona nagle się zamknie, więc nie tracisz niezapisanej pracy.",
          "Gdy przez kilka dni prosisz Stellę o to samo, proponuje, że będzie to robić za ciebie według harmonogramu. Przy włączonym Always-on Stella ustawia to sama.",
          "Widoki HTML w czacie zawsze pokazują prawdziwy podgląd strony.",
          "Stella uruchamia się teraz tak samo na Windows, Mac i Linux, więc gdy aktualizacja źle działa, wszędzie sama wraca do ostatniej dobrej wersji.",
          "Strony HTML otwierane w Stelli wczytują tylko własne pliki i publiczny internet, nic więcej z twojego komputera ani sieci domowej.",
          "Widok lub Aplikacja, które ktoś ci udostępnił, nie widzą twojego Drive.",
          "Widok lub Aplikacja z udostępnionego linku działa dopiero po naciśnięciu „Uruchom”.",
          "Stella może usuwać za ciebie Widoki i Aplikacje. Trafiają do „Ostatnio usunięte”, skąd możesz je przywrócić.",
          "Widoki z animacjami zużywają dużo mniej energii, także po ich zamknięciu.",
          "Aplikacje dołączone do Stelli nigdy nie usuwają twoich plików na zawsze bez pytania. Pliki trafiają do Kosza na twoim komputerze.",
          "Pliki z Drive, których używasz w dowolnej aplikacji, zostają na komputerze, a pliki, które wcześniejsza wersja przez pomyłkę zostawiła tylko online, wracają.",
          "Na Linuksie aktualizacja wymagająca ponownego uruchomienia wchodzi sama, gdy cię nie ma, zamiast czekać, aż naciśniesz „Aktualizuj”.",
          "Stella rysuje szybciej i zużywa mniej pamięci w bezczynności.",
          "Animacja Stelli u góry okna nie miga już, gdy ona pracuje.",
        ],
      },
      sv: {
        title: "Uppdateringar som bara kommer, och Musik med ett tryck",
        summary: "Uppdateringar kommer nu färdiga och går ofta in utan omstart, och Musik startar med ett tryck och tonar över från låt till låt.",
        highlights: [
          { title: "Uppdateringar på en sekund", text: "Uppdateringar kommer som en färdig app, utan något att installera eller bygga på din dator. De som bara ändrar det du ser går in i det öppna fönstret; resten startar om på ungefär en sekund." },
          { title: "Musik startar med ett tryck", text: "Tryck på en genre så spelas den, och kontrollerna stannar på sin plats. Varje låt tonar över i nästa, ”Föregående låt” tar dig tillbaka, och i ett smalt fönster öppnas ditt Bibliotek från höger." },
        ],
        more: [
          "Appar och filer som Stella öppnar åt dig fortsätter köra även om hon stängs oväntat, så du förlorar inget osparat arbete.",
          "När du ber Stella om samma sak flera dagar erbjuder hon sig att göra det åt dig på ett schema. Med Always-on Stella på ordnar hon det själv.",
          "HTML-Vyer i en chatt visar alltid en riktig förhandsvisning av sidan.",
          "Stella startar nu på samma sätt på Windows, Mac och Linux, så om en uppdatering strular går hon själv tillbaka till den senaste version som fungerade, överallt.",
          "HTML-sidor du öppnar i Stella laddar bara sina egna filer och det öppna internet, inget annat från din dator eller ditt hemnätverk.",
          "En Vy eller App som någon delar med dig kan inte se din Drive.",
          "En Vy eller App från en delad länk körs först när du trycker på ”Kör”.",
          "Stella kan radera Vyer och Appar åt dig. De hamnar i ”Nyligen raderade”, där du kan återställa dem.",
          "Vyer med animationer drar mycket mindre ström, även efter att du stängt dem.",
          "Appar som följer med Stella raderar aldrig dina filer för gott utan att fråga. Filerna hamnar i datorns Papperskorg.",
          "Drive-filer du använder i någon app stannar på datorn, och filer som en tidigare version av misstag lämnade bara online kommer tillbaka.",
          "På Linux går en uppdatering som kräver omstart in av sig själv medan du är borta, i stället för att vänta på att du trycker på ”Uppdatera”.",
          "Stella ritar snabbare och använder mindre minne i vila.",
          "Stellas animation överst i fönstret blinkar inte längre medan hon arbetar.",
        ],
      },
      nb: {
        title: "Oppdateringer som bare kommer, og Musikk med ett trykk",
        summary: "Oppdateringer kommer nå ferdige og går ofte inn uten omstart, og Musikk starter med ett trykk og glir over fra sang til sang.",
        highlights: [
          { title: "Oppdateringer på et sekund", text: "Oppdateringer kommer som en ferdig app, uten noe å installere eller bygge på datamaskinen din. De som bare endrer det du ser, går inn i det åpne vinduet; resten starter på nytt på omtrent et sekund." },
          { title: "Musikk starter med ett trykk", text: "Trykk på en sjanger, så spilles den, og kontrollene blir på plass. Hver sang glir over i den neste, «Forrige sang» tar deg tilbake, og i et smalt vindu åpnes Biblioteket ditt fra høyre." },
        ],
        more: [
          "Apper og filer Stella åpner for deg, fortsetter å kjøre selv om hun lukkes uventet, så du mister ikke arbeid som ikke er lagret.",
          "Når du ber Stella om det samme flere dager, tilbyr hun å gjøre det for deg på en tidsplan. Med Always-on Stella på ordner hun det selv.",
          "HTML-Visninger i en chat viser alltid en ekte forhåndsvisning av siden.",
          "Stella starter nå på samme måte på Windows, Mac og Linux, så hvis en oppdatering oppfører seg rart, går hun selv tilbake til den siste versjonen som fungerte, overalt.",
          "HTML-sider du åpner i Stella, laster bare sine egne filer og det åpne internett, ingenting annet fra datamaskinen eller hjemmenettverket ditt.",
          "En Visning eller App noen deler med deg, kan ikke se Drive-en din.",
          "En Visning eller App fra en delt lenke kjører først når du trykker «Kjør».",
          "Stella kan slette Visninger og Apper for deg. De havner i «Nylig slettet», der du kan gjenopprette dem.",
          "Visninger med animasjoner bruker mye mindre strøm, også etter at du har lukket dem.",
          "Apper som følger med Stella, sletter aldri filene dine for godt uten å spørre. Filene havner i datamaskinens Papirkurv.",
          "Drive-filer du bruker i en hvilken som helst app, blir på datamaskinen, og filer en tidligere versjon ved en feil lot ligge bare på nett, kommer tilbake.",
          "På Linux går en oppdatering som trenger omstart inn av seg selv mens du er borte, i stedet for å vente på at du trykker «Oppdater».",
          "Stella tegner raskere og bruker mindre minne i hvile.",
          "Stellas animasjon øverst i vinduet blinker ikke lenger mens hun jobber.",
        ],
      },
      da: {
        title: "Opdateringer, der bare kommer, og Musik med et tryk",
        summary: "Opdateringer kommer nu færdige og går ofte ind uden genstart, og Musik starter med et tryk og glider fra sang til sang.",
        highlights: [
          { title: "Opdateringer på et sekund", text: "Opdateringer kommer som en færdig app, uden noget at installere eller bygge på din computer. De, der kun ændrer det, du ser, går ind i det åbne vindue; resten genstarter på omkring et sekund." },
          { title: "Musik starter med et tryk", text: "Tryk på en genre, så spiller den, og knapperne bliver på deres plads. Hver sang glider over i den næste, \"Forrige sang\" fører dig tilbage, og i et smalt vindue åbner dit Bibliotek fra højre." },
        ],
        more: [
          "Apps og filer, som Stella åbner for dig, bliver ved med at køre, selv hvis hun lukker uventet, så du ikke mister arbejde, der ikke er gemt.",
          "Når du beder Stella om det samme flere dage, tilbyder hun at gøre det for dig efter en tidsplan. Med Always-on Stella slået til sætter hun det selv op.",
          "HTML-Visninger i en chat viser altid en rigtig forhåndsvisning af siden.",
          "Stella starter nu på samme måde på Windows, Mac og Linux, så hvis en opdatering driller, går hun selv tilbage til den seneste version, der virkede, overalt.",
          "HTML-sider, du åbner i Stella, indlæser kun deres egne filer og det åbne internet, intet andet fra din computer eller dit hjemmenetværk.",
          "En Visning eller App, som nogen deler med dig, kan ikke se dit Drive.",
          "En Visning eller App fra et delt link kører først, når du trykker på \"Kør\".",
          "Stella kan slette Visninger og Apps for dig. De havner i \"Nyligt slettet\", hvor du kan gendanne dem.",
          "Visninger med animationer bruger meget mindre strøm, også efter du har lukket dem.",
          "Apps, der følger med Stella, sletter aldrig dine filer for altid uden at spørge. Filerne havner i din computers Papirkurv.",
          "Drive-filer, du bruger i en hvilken som helst app, bliver på din computer, og filer, som en tidligere version ved en fejl kun lod ligge online, kommer tilbage.",
          "På Linux går en opdatering, der kræver genstart, ind af sig selv, mens du er væk, i stedet for at vente på, at du trykker på \"Opdater\".",
          "Stella tegner hurtigere og bruger mindre hukommelse i hvile.",
          "Stellas animation øverst i vinduet blinker ikke længere, mens hun arbejder.",
        ],
      },
      fi: {
        title: "Päivitykset, jotka vain tulevat, ja Musiikki yhdellä napautuksella",
        summary: "Päivitykset tulevat nyt valmiina ja menevät usein sisään ilman uudelleenkäynnistystä, ja Musiikki alkaa yhdellä napautuksella ja liukuu kappaleesta toiseen.",
        highlights: [
          { title: "Päivitykset sekunnissa", text: "Päivitykset tulevat valmiina sovelluksena, eikä tietokoneellasi tarvitse asentaa tai koota mitään. Vain näkymää muuttavat päivitykset vaihtuvat avoimeen ikkunaan; muut käynnistyvät uudelleen noin sekunnissa." },
          { title: "Musiikki alkaa napautuksella", text: "Napauta tyylilajia, niin se alkaa soida, ja säätimet pysyvät paikallaan. Jokainen kappale liukuu seuraavaan, ”Edellinen kappale” vie takaisin, ja kapeassa ikkunassa Kirjastosi aukeaa oikealta." },
        ],
        more: [
          "Sovellukset ja tiedostot, jotka Stella avaa sinulle, pysyvät käynnissä, vaikka Stella sulkeutuisi odottamatta, joten tallentamaton työ ei katoa.",
          "Kun pyydät Stellalta samaa asiaa useana päivänä, se tarjoutuu tekemään sen puolestasi aikataulun mukaan. Kun Always-on Stella on päällä, se järjestää sen itse.",
          "Keskustelun HTML-Näkymät näyttävät aina sivun oikean esikatselun.",
          "Stella käynnistyy nyt samalla tavalla Windowsissa, Macissa ja Linuxissa, joten jos päivitys toimii huonosti, se palaa itse viimeisimpään toimivaan versioon kaikkialla.",
          "Stellassa avaamasi HTML-sivut lataavat vain omat tiedostonsa ja julkisen internetin, eivät mitään muuta tietokoneeltasi tai kotiverkostasi.",
          "Näkymä tai Sovellus, jonka joku jakaa kanssasi, ei näe Driveasi.",
          "Jaetusta linkistä tuleva Näkymä tai Sovellus käynnistyy vasta, kun painat ”Suorita”.",
          "Stella voi poistaa Näkymiä ja Sovelluksia puolestasi. Ne siirtyvät kohtaan ”Äskettäin poistetut”, josta voit palauttaa ne.",
          "Animaatioita sisältävät Näkymät kuluttavat paljon vähemmän virtaa, myös sulkemisen jälkeen.",
          "Stellan mukana tulevat sovellukset eivät koskaan poista tiedostojasi lopullisesti kysymättä. Tiedostot menevät tietokoneesi Roskakoriin.",
          "Drive-tiedostot, joita käytät missä tahansa sovelluksessa, pysyvät tietokoneellasi, ja tiedostot, jotka aiempi versio jätti vahingossa vain verkkoon, palaavat.",
          "Linuxissa uudelleenkäynnistystä vaativa päivitys asentuu itsestään, kun olet poissa, eikä odota, että painat ”Päivitä”.",
          "Stella piirtää nopeammin ja käyttää vähemmän muistia levossa.",
          "Stellan animaatio ikkunan yläreunassa ei enää vilku, kun se työskentelee.",
        ],
      },
      cs: {
        title: "Aktualizace, které prostě přijdou, a Hudba na jedno klepnutí",
        summary: "Aktualizace teď přicházejí hotové a často se nasadí bez restartu, a Hudba se spustí jedním klepnutím a plynule přechází ze skladby do skladby.",
        highlights: [
          { title: "Aktualizace za sekundu", text: "Aktualizace přicházejí jako hotová aplikace, na počítači se nic neinstaluje ani nesestavuje. Ty, které mění jen to, co vidíte, se nasadí do otevřeného okna; ostatní se restartují zhruba za sekundu." },
          { title: "Hudba na jedno klepnutí", text: "Klepněte na žánr a začne hrát, ovládání přitom zůstává na místě. Každá skladba plynule přejde do další, „Předchozí skladba“ vás vrátí zpět a v úzkém okně se vaše Knihovna otevře zprava." },
        ],
        more: [
          "Aplikace a soubory, které vám Stella otevře, běží dál, i když se nečekaně zavře, takže nepřijdete o neuloženou práci.",
          "Když Stellu několik dní žádáte o totéž, nabídne, že to za vás bude dělat podle plánu. Se zapnutým Always-on Stella to nastaví sama.",
          "HTML Zobrazení v chatu vždy ukazují skutečný náhled stránky.",
          "Stella se teď spouští stejně ve Windows, na Macu i v Linuxu, takže když aktualizace zlobí, všude se sama vrátí k poslední verzi, která fungovala.",
          "Stránky HTML, které ve Stelle otevřete, načítají jen své vlastní soubory a veřejný internet, nic dalšího z vašeho počítače ani domácí sítě.",
          "Zobrazení nebo Aplikace, které s vámi někdo sdílí, nevidí váš Drive.",
          "Zobrazení nebo Aplikace ze sdíleného odkazu se spustí až poté, co stisknete „Spustit“.",
          "Stella za vás může mazat Zobrazení a Aplikace. Skončí v „Nedávno smazané“, odkud je můžete obnovit.",
          "Zobrazení s animacemi spotřebují mnohem méně energie, i po zavření.",
          "Aplikace dodávané se Stellou nikdy nesmažou vaše soubory natrvalo bez zeptání. Soubory jdou do Koše ve vašem počítači.",
          "Soubory z Drive, které používáte v jakékoli aplikaci, zůstanou v počítači, a soubory, které dřívější verze omylem nechala jen online, se vrátí.",
          "V Linuxu se aktualizace, která potřebuje restart, nasadí sama, když nejste u počítače, místo aby čekala, až stisknete „Aktualizovat“.",
          "Stella kreslí rychleji a v klidu spotřebuje méně paměti.",
          "Animace Stelly v horní části okna už během její práce nebliká.",
        ],
      },
      el: {
        title: "Ενημερώσεις που απλώς έρχονται, και Μουσική με ένα πάτημα",
        summary: "Οι ενημερώσεις έρχονται πλέον έτοιμες και συχνά μπαίνουν χωρίς επανεκκίνηση, και η Μουσική ξεκινά με ένα πάτημα και περνά ομαλά από τραγούδι σε τραγούδι.",
        highlights: [
          { title: "Ενημερώσεις σε ένα δευτερόλεπτο", text: "Οι ενημερώσεις έρχονται ως έτοιμη εφαρμογή, χωρίς τίποτα να εγκατασταθεί ή να μεταγλωττιστεί στον υπολογιστή σας. Όσες αλλάζουν μόνο ό,τι βλέπετε μπαίνουν στο ανοιχτό παράθυρο· οι υπόλοιπες κάνουν επανεκκίνηση σε περίπου ένα δευτερόλεπτο." },
          { title: "Η Μουσική ξεκινά με ένα πάτημα", text: "Πατήστε ένα είδος και αρχίζει να παίζει, με τα χειριστήρια να μένουν στη θέση τους. Κάθε τραγούδι περνά ομαλά στο επόμενο, το «Προηγούμενο τραγούδι» σας γυρίζει πίσω, και σε στενό παράθυρο η Βιβλιοθήκη σας ανοίγει από τα δεξιά." },
        ],
        more: [
          "Οι εφαρμογές και τα αρχεία που ανοίγει η Stella για εσάς συνεχίζουν να τρέχουν ακόμη κι αν εκείνη κλείσει απρόσμενα, ώστε να μη χάνετε δουλειά που δεν έχει αποθηκευτεί.",
          "Όταν ζητάτε από τη Stella το ίδιο πράγμα για αρκετές μέρες, προσφέρεται να το κάνει για εσάς με πρόγραμμα. Με το Always-on Stella ενεργό, το ρυθμίζει μόνη της.",
          "Οι Προβολές HTML σε μια συνομιλία δείχνουν πάντα πραγματική προεπισκόπηση της σελίδας.",
          "Η Stella ξεκινά πλέον με τον ίδιο τρόπο σε Windows, Mac και Linux, οπότε αν μια ενημέρωση δυσλειτουργεί, επιστρέφει μόνη της στην τελευταία έκδοση που λειτουργούσε, παντού.",
          "Οι σελίδες HTML που ανοίγετε στη Stella φορτώνουν μόνο τα δικά τους αρχεία και το δημόσιο διαδίκτυο, τίποτε άλλο από τον υπολογιστή ή το οικιακό σας δίκτυο.",
          "Μια Προβολή ή Εφαρμογή που μοιράζεται κάποιος μαζί σας δεν μπορεί να δει το Drive σας.",
          "Μια Προβολή ή Εφαρμογή από κοινόχρηστο σύνδεσμο εκτελείται μόνο αφού πατήσετε «Εκτέλεση».",
          "Η Stella μπορεί να διαγράφει Προβολές και Εφαρμογές για εσάς. Πηγαίνουν στα «Πρόσφατα διαγραμμένα», από όπου μπορείτε να τις επαναφέρετε.",
          "Οι Προβολές με κινούμενα σχέδια καταναλώνουν πολύ λιγότερη ενέργεια, και αφού τις κλείσετε.",
          "Οι εφαρμογές που έρχονται με τη Stella δεν διαγράφουν ποτέ οριστικά τα αρχεία σας χωρίς να ρωτήσουν. Τα αρχεία πηγαίνουν στα Απορρίμματα του υπολογιστή σας.",
          "Τα αρχεία του Drive που χρησιμοποιείτε σε οποιαδήποτε εφαρμογή μένουν στον υπολογιστή σας, και όσα μια παλαιότερη έκδοση άφησε κατά λάθος μόνο online επιστρέφουν.",
          "Στο Linux, μια ενημέρωση που χρειάζεται επανεκκίνηση μπαίνει μόνη της όσο λείπετε, αντί να περιμένει να πατήσετε «Ενημέρωση».",
          "Η Stella σχεδιάζει πιο γρήγορα και χρησιμοποιεί λιγότερη μνήμη όταν είναι αδρανής.",
          "Το κινούμενο σχέδιο της Stella στο πάνω μέρος του παραθύρου δεν αναβοσβήνει πια όσο εκείνη δουλεύει.",
        ],
      },
      tr: {
        title: "Kendiliğinden gelen güncellemeler ve tek dokunuşla Müzik",
        summary: "Güncellemeler artık hazır geliyor ve çoğu zaman yeniden başlatmadan devreye giriyor; Müzik de tek dokunuşla başlıyor ve şarkıdan şarkıya yumuşakça geçiyor.",
        highlights: [
          { title: "Bir saniyede güncelleme", text: "Güncellemeler bitmiş bir uygulama olarak gelir; bilgisayarınızda kurulacak ya da derlenecek bir şey yoktur. Yalnızca gördüğünüzü değiştirenler açık pencereye doğrudan girer, diğerleri yaklaşık bir saniyede yeniden başlar." },
          { title: "Müzik tek dokunuşla başlar", text: "Bir türe dokunun, çalmaya başlasın; kontroller yerinde kalır. Her şarkı bir sonrakine yumuşakça geçer, \"Önceki şarkı\" sizi geri götürür ve dar bir pencerede Kitaplığınız sağdan açılır." },
        ],
        more: [
          "Stella'nın sizin için açtığı uygulamalar ve dosyalar, Stella beklenmedik şekilde kapansa bile çalışmaya devam eder; kaydedilmemiş işiniz kaybolmaz.",
          "Stella'dan birkaç gün aynı şeyi istediğinizde, bunu sizin için bir programla yapmayı önerir. Always-on Stella açıksa kendisi kurar.",
          "Sohbetteki HTML Görünümleri artık her zaman sayfanın gerçek bir önizlemesini gösteriyor.",
          "Stella artık Windows, Mac ve Linux'ta aynı şekilde başlıyor; bir güncelleme sorun çıkarırsa her yerde kendiliğinden çalışan son sürüme döner.",
          "Stella'da açtığınız HTML sayfaları yalnızca kendi dosyalarını ve genel interneti yükler; bilgisayarınızdan veya ev ağınızdan başka hiçbir şeye erişmez.",
          "Birinin sizinle paylaştığı bir Görünüm veya Uygulama Drive'ınızı göremez.",
          "Paylaşılan bir bağlantıdan gelen Görünüm veya Uygulama, ancak \"Çalıştır\"a bastıktan sonra çalışır.",
          "Stella sizin için Görünümleri ve Uygulamaları silebilir. Bunlar \"Son silinenler\"e gider ve oradan geri yükleyebilirsiniz.",
          "Animasyonlu Görünümler çok daha az enerji harcıyor, kapattıktan sonra da.",
          "Stella ile gelen uygulamalar dosyalarınızı sormadan asla kalıcı olarak silmez. Dosyalar bilgisayarınızın Çöp Kutusu'na gider.",
          "Herhangi bir uygulamada kullandığınız Drive dosyaları bilgisayarınızda kalır; önceki bir sürümün yanlışlıkla yalnızca çevrimiçi bıraktığı dosyalar da geri gelir.",
          "Linux'ta yeniden başlatma gerektiren bir güncelleme, \"Güncelle\"ye basmanızı beklemek yerine siz yokken kendiliğinden yüklenir.",
          "Stella daha hızlı çiziyor ve boştayken daha az bellek kullanıyor.",
          "Pencerenin üstündeki Stella animasyonu artık o çalışırken yanıp sönmüyor.",
        ],
      },
      ro: {
        title: "Actualizări care pur și simplu sosesc, și Muzică dintr-o atingere",
        summary: "Actualizările sosesc acum gata de folosit și adesea intră fără repornire, iar Muzica pornește dintr-o atingere și trece lin de la o melodie la alta.",
        highlights: [
          { title: "Actualizări într-o secundă", text: "Actualizările sosesc ca o aplicație gata făcută, fără nimic de instalat sau compilat pe computerul tău. Cele care schimbă doar ce vezi intră în fereastra deschisă; restul repornesc în aproximativ o secundă." },
          { title: "Muzica pornește dintr-o atingere", text: "Atinge un gen și începe să cânte, iar comenzile rămân la locul lor. Fiecare melodie trece lin în următoarea, „Melodia anterioară” te duce înapoi, iar într-o fereastră îngustă Biblioteca ta se deschide din dreapta." },
        ],
        more: [
          "Aplicațiile și fișierele pe care Stella le deschide pentru tine continuă să ruleze chiar dacă ea se închide pe neașteptate, așa că nu pierzi munca nesalvată.",
          "Când îi ceri Stellei același lucru în mai multe zile, se oferă să-l facă pentru tine după un program. Cu Always-on Stella pornit, îl configurează singură.",
          "Vizualizările HTML dintr-un chat arată mereu o previzualizare reală a paginii.",
          "Stella pornește acum la fel pe Windows, Mac și Linux, așa că dacă o actualizare nu merge bine, revine singură peste tot la ultima versiune care funcționa.",
          "Paginile HTML pe care le deschizi în Stella încarcă doar propriile fișiere și internetul public, nimic altceva de pe computerul sau din rețeaua ta de acasă.",
          "O Vizualizare sau Aplicație pe care cineva o partajează cu tine nu îți poate vedea Drive-ul.",
          "O Vizualizare sau Aplicație dintr-un link partajat rulează doar după ce apeși „Rulează”.",
          "Stella poate șterge Vizualizări și Aplicații pentru tine. Ajung în „Șterse recent”, de unde le poți restaura.",
          "Vizualizările cu animații consumă mult mai puțină energie, și după ce le închizi.",
          "Aplicațiile care vin cu Stella nu îți șterg niciodată definitiv fișierele fără să întrebe. Fișierele ajung în Coșul de gunoi al computerului.",
          "Fișierele din Drive pe care le folosești în orice aplicație rămân pe computer, iar cele pe care o versiune anterioară le-a lăsat din greșeală doar online revin.",
          "Pe Linux, o actualizare care cere repornire intră singură cât timp nu ești la computer, în loc să aștepte să apeși „Actualizează”.",
          "Stella desenează mai repede și folosește mai puțină memorie în repaus.",
          "Animația Stellei din partea de sus a ferestrei nu mai clipește cât timp lucrează.",
        ],
      },
      hu: {
        title: "Frissítések, amelyek egyszerűen megérkeznek, és Zene egy koppintásra",
        summary: "A frissítések most készen érkeznek, és gyakran újraindítás nélkül élesednek, a Zene pedig egy koppintásra indul, és a dalok egymásba úsznak.",
        highlights: [
          { title: "Frissítés egy másodperc alatt", text: "A frissítések kész appként érkeznek, a számítógépeden semmit sem kell telepíteni vagy fordítani. Amelyik csak azt változtatja, amit látsz, az a nyitott ablakba kerül; a többi nagyjából egy másodperc alatt újraindul." },
          { title: "A Zene egy koppintásra indul", text: "Koppints egy műfajra, és már szól is, a vezérlők pedig a helyükön maradnak. Minden dal átúszik a következőbe, az „Előző dal” visszavisz, keskeny ablakban pedig a Könyvtárad jobbról nyílik." },
        ],
        more: [
          "A Stella által neked megnyitott appok és fájlok akkor is futnak tovább, ha a Stella váratlanul bezárul, így nem veszik el a nem mentett munka.",
          "Ha több napon át ugyanazt kéred a Stellától, felajánlja, hogy ütemezve elvégzi helyetted. Bekapcsolt Always-on Stella mellett maga állítja be.",
          "A csevegésben lévő HTML-Nézetek mindig az oldal valódi előnézetét mutatják.",
          "A Stella mostantól ugyanúgy indul Windowson, Macen és Linuxon, így ha egy frissítés rosszul működik, mindenhol magától visszatér az utolsó jól működő verzióhoz.",
          "A Stellában megnyitott HTML-oldalak csak a saját fájljaikat és a nyilvános internetet töltik be, semmi mást a számítógépedről vagy az otthoni hálózatodból.",
          "Egy Nézet vagy App, amit valaki megoszt veled, nem látja a Drive-odat.",
          "Egy megosztott linkről érkező Nézet vagy App csak azután fut, hogy megnyomod a „Futtatás” gombot.",
          "A Stella törölhet helyetted Nézeteket és Appokat. Ezek a „Nemrég töröltek” közé kerülnek, ahonnan visszaállíthatod őket.",
          "Az animált Nézetek sokkal kevesebb energiát használnak, bezárás után is.",
          "A Stellával érkező appok soha nem törlik végleg a fájljaidat kérdés nélkül. A fájlok a számítógéped Kukájába kerülnek.",
          "A bármelyik appban használt Drive-fájlok a számítógépeden maradnak, és azok a fájlok, amelyeket egy korábbi verzió tévedésből csak online hagyott, visszajönnek.",
          "Linuxon az újraindítást igénylő frissítés magától települ, amíg nem vagy a gépnél, ahelyett hogy arra várna, hogy megnyomd a „Frissítés” gombot.",
          "A Stella gyorsabban rajzol, és tétlenül kevesebb memóriát használ.",
          "A Stella animációja az ablak tetején már nem villog munka közben.",
        ],
      },
      ar: {
        title: "تحديثات تصل من تلقاء نفسها، والموسيقى بلمسة",
        summary: "صارت التحديثات تصل جاهزة للعمل وكثيرًا ما تدخل دون إعادة تشغيل، وتبدأ الموسيقى بلمسة وتنتقل بسلاسة من أغنية إلى أخرى.",
        highlights: [
          { title: "تحديثات في ثانية", text: "تصل التحديثات تطبيقًا جاهزًا، دون أي شيء يُثبَّت أو يُبنى على جهازك. التحديثات التي تغيّر ما تراه فقط تدخل إلى النافذة المفتوحة مباشرة، والباقي يعيد التشغيل في نحو ثانية." },
          { title: "الموسيقى تبدأ بلمسة", text: "المس نوعًا فيبدأ التشغيل، وتبقى أزرار التحكم في مكانها. تنتقل كل أغنية بسلاسة إلى التالية، و«الأغنية السابقة» تعيدك إلى الوراء، وفي النافذة الضيقة تُفتح المكتبة من اليمين." },
        ],
        more: [
          "التطبيقات والملفات التي تفتحها Stella لك تواصل العمل حتى لو أُغلقت Stella فجأة، فلا تخسر عملًا لم تحفظه.",
          "حين تطلب من Stella الشيء نفسه في عدة أيام، تعرض أن تفعله لك وفق جدول. وإذا كان Always-on Stella مفعّلًا، تُعدّه بنفسها.",
          "صارت عروض HTML في المحادثة تعرض دائمًا معاينة حقيقية للصفحة.",
          "صارت Stella تبدأ بالطريقة نفسها على Windows وMac وLinux، فإذا تعطّل تحديث تعود من تلقاء نفسها إلى آخر إصدار سليم على كل الأجهزة.",
          "صفحات HTML التي تفتحها في Stella لا تحمّل إلا ملفاتها والإنترنت العام، ولا شيء آخر من جهازك أو شبكتك المنزلية.",
          "العرض أو التطبيق الذي يشاركه أحدهم معك لا يستطيع رؤية Drive الخاص بك.",
          "العرض أو التطبيق القادم من رابط مُشارَك لا يعمل إلا بعد أن تضغط «تشغيل».",
          "تستطيع Stella حذف العروض والتطبيقات نيابةً عنك. تذهب إلى «المحذوفة مؤخرًا»، حيث يمكنك استعادتها.",
          "صارت العروض المتحركة تستهلك طاقة أقل بكثير، حتى بعد إغلاقها.",
          "التطبيقات المرفقة مع Stella لا تحذف ملفاتك نهائيًا أبدًا دون أن تسأل. تذهب الملفات إلى المهملات في جهازك.",
          "ملفات Drive التي تستخدمها في أي تطبيق تبقى على جهازك، والملفات التي جعلها إصدار سابق متاحة عبر الإنترنت فقط عن طريق الخطأ تعود.",
          "على Linux، يدخل التحديث الذي يحتاج إلى إعادة تشغيل من تلقاء نفسه أثناء غيابك، بدلًا من انتظار أن تضغط «تحديث».",
          "صارت Stella ترسم أسرع وتستخدم ذاكرة أقل وهي خاملة.",
          "لم تعد حركة Stella أعلى النافذة تومض أثناء عملها.",
        ],
      },
      hi: {
        title: "अपने आप आने वाले अपडेट, और एक टैप में संगीत",
        summary: "अपडेट अब तैयार होकर आते हैं और अक्सर बिना रीस्टार्ट के लग जाते हैं, और संगीत एक टैप में शुरू होता है और एक गाने से दूसरे में धीरे से बदलता है।",
        highlights: [
          { title: "एक सेकंड में अपडेट", text: "अपडेट तैयार ऐप के रूप में आते हैं, आपके कंप्यूटर पर कुछ इंस्टॉल या बिल्ड नहीं करना पड़ता। जो अपडेट सिर्फ़ दिखने वाली चीज़ें बदलते हैं वे खुली विंडो में ही लग जाते हैं; बाकी लगभग एक सेकंड में रीस्टार्ट होते हैं।" },
          { title: "संगीत एक टैप में शुरू", text: "कोई शैली टैप करें और वह बजने लगती है, कंट्रोल अपनी जगह पर बने रहते हैं। हर गाना धीरे से अगले में बदलता है, «पिछला गाना» आपको पीछे ले जाता है, और पतली विंडो में आपकी लाइब्रेरी दाईं ओर से खुलती है।" },
        ],
        more: [
          "Stella आपके लिए जो ऐप्स और फ़ाइलें खोलती है, वे Stella के अचानक बंद होने पर भी चलती रहती हैं, ताकि बिना सेव किया काम न खोए।",
          "जब आप कई दिनों तक Stella से एक ही चीज़ माँगते हैं, तो वह उसे शेड्यूल पर आपके लिए करने की पेशकश करती है। Always-on Stella चालू हो, तो वह खुद सेट कर देती है।",
          "चैट में HTML व्यू अब हमेशा पेज का असली प्रीव्यू दिखाते हैं।",
          "Stella अब Windows, Mac और Linux पर एक ही तरह शुरू होती है, इसलिए अगर कोई अपडेट गड़बड़ करे, तो वह हर जगह अपने आप पिछले ठीक चलने वाले वर्शन पर लौट जाती है।",
          "Stella में खोले गए HTML पेज सिर्फ़ अपनी फ़ाइलें और सार्वजनिक इंटरनेट लोड करते हैं, आपके कंप्यूटर या घर के नेटवर्क से और कुछ नहीं।",
          "कोई आपके साथ जो व्यू या ऐप शेयर करे, वह आपका Drive नहीं देख सकता।",
          "शेयर किए गए लिंक से आया व्यू या ऐप तभी चलता है जब आप «चलाएँ» दबाते हैं।",
          "Stella आपके लिए व्यू और ऐप्स मिटा सकती है। वे «हाल ही में मिटाए गए» में जाते हैं, जहाँ से आप उन्हें वापस ला सकते हैं।",
          "एनिमेशन वाले व्यू अब बहुत कम बिजली खाते हैं, उन्हें बंद करने के बाद भी।",
          "Stella के साथ आने वाले ऐप्स बिना पूछे आपकी फ़ाइलें कभी हमेशा के लिए नहीं मिटाते। फ़ाइलें आपके कंप्यूटर के ट्रैश में जाती हैं।",
          "किसी भी ऐप में इस्तेमाल की गई Drive फ़ाइलें आपके कंप्यूटर पर रहती हैं, और जिन फ़ाइलों को पिछले वर्शन ने गलती से सिर्फ़ ऑनलाइन कर दिया था, वे वापस आ जाती हैं।",
          "Linux पर, रीस्टार्ट वाला अपडेट आपके «अपडेट करें» दबाने का इंतज़ार किए बिना, आपके दूर रहने पर अपने आप लग जाता है।",
          "Stella तेज़ी से ड्रॉ करती है और खाली बैठे कम मेमोरी लेती है।",
          "विंडो के ऊपर Stella का एनिमेशन अब उसके काम करते समय नहीं टिमटिमाता।",
        ],
      },
      id: {
        title: "Pembaruan yang langsung datang, dan Musik dengan sekali ketuk",
        summary: "Pembaruan kini datang siap pakai dan sering masuk tanpa memulai ulang, dan Musik mulai dengan sekali ketuk dan berpindah mulus dari lagu ke lagu.",
        highlights: [
          { title: "Pembaruan dalam sedetik", text: "Pembaruan datang sebagai aplikasi jadi, tanpa ada yang perlu dipasang atau dibangun di komputer Anda. Yang hanya mengubah tampilan langsung masuk ke jendela yang terbuka; sisanya memulai ulang dalam sekitar satu detik." },
          { title: "Musik mulai dengan sekali ketuk", text: "Ketuk genre dan langsung diputar, dengan kontrol yang tetap di tempatnya. Tiap lagu menyatu mulus ke lagu berikutnya, \"Lagu sebelumnya\" membawa Anda kembali, dan di jendela sempit Pustaka Anda terbuka dari kanan." },
        ],
        more: [
          "Aplikasi dan berkas yang dibuka Stella untuk Anda tetap berjalan meski Stella tertutup tiba-tiba, jadi pekerjaan yang belum disimpan tidak hilang.",
          "Saat Anda meminta hal yang sama kepada Stella di beberapa hari, ia menawarkan untuk mengerjakannya untuk Anda secara terjadwal. Jika Always-on Stella aktif, ia menyiapkannya sendiri.",
          "Tampilan HTML di obrolan kini selalu menunjukkan pratinjau asli halamannya.",
          "Stella kini dimulai dengan cara yang sama di Windows, Mac, dan Linux, jadi jika pembaruan bermasalah, ia kembali sendiri ke versi terakhir yang baik di mana pun.",
          "Halaman HTML yang Anda buka di Stella hanya memuat berkasnya sendiri dan internet publik, tidak ada yang lain dari komputer atau jaringan rumah Anda.",
          "Tampilan atau Aplikasi yang dibagikan seseorang kepada Anda tidak bisa melihat Drive Anda.",
          "Tampilan atau Aplikasi dari tautan yang dibagikan baru berjalan setelah Anda menekan \"Jalankan\".",
          "Stella bisa menghapus Tampilan dan Aplikasi untuk Anda. Semuanya masuk ke \"Baru dihapus\", tempat Anda bisa memulihkannya.",
          "Tampilan dengan animasi memakai daya jauh lebih sedikit, juga setelah Anda menutupnya.",
          "Aplikasi bawaan Stella tidak pernah menghapus berkas Anda selamanya tanpa bertanya. Berkas masuk ke Sampah di komputer Anda.",
          "Berkas Drive yang Anda pakai di aplikasi apa pun tetap ada di komputer Anda, dan berkas yang secara keliru dibuat hanya online oleh versi sebelumnya kembali lagi.",
          "Di Linux, pembaruan yang perlu memulai ulang masuk sendiri saat Anda tidak di depan komputer, bukan menunggu Anda menekan \"Perbarui\".",
          "Stella menggambar lebih cepat dan memakai lebih sedikit memori saat diam.",
          "Animasi Stella di bagian atas jendela tidak lagi berkedip saat ia bekerja.",
        ],
      },
      vi: {
        title: "Bản cập nhật tự đến, và Âm nhạc chỉ với một chạm",
        summary: "Bản cập nhật giờ đến sẵn sàng để chạy và thường áp dụng mà không cần khởi động lại, còn Âm nhạc bắt đầu chỉ với một chạm và chuyển mượt từ bài này sang bài khác.",
        highlights: [
          { title: "Cập nhật trong một giây", text: "Bản cập nhật đến dưới dạng một ứng dụng hoàn chỉnh, không cần cài đặt hay dựng gì trên máy tính của bạn. Bản chỉ thay đổi những gì bạn thấy sẽ vào thẳng cửa sổ đang mở; các bản còn lại khởi động lại trong khoảng một giây." },
          { title: "Âm nhạc bắt đầu với một chạm", text: "Chạm vào một thể loại là nhạc phát ngay, các nút điều khiển vẫn ở nguyên chỗ. Mỗi bài chuyển mượt sang bài tiếp theo, \"Bài trước\" đưa bạn quay lại, và trong cửa sổ hẹp, Thư viện của bạn mở ra từ bên phải." },
        ],
        more: [
          "Ứng dụng và tệp Stella mở cho bạn vẫn chạy kể cả khi cô bất ngờ đóng, nên bạn không mất phần việc chưa lưu.",
          "Khi bạn nhờ Stella cùng một việc trong nhiều ngày, cô đề nghị làm việc đó cho bạn theo lịch. Khi bật Always-on Stella, cô tự thiết lập.",
          "Chế độ xem HTML trong cuộc trò chuyện giờ luôn hiện bản xem trước thật của trang.",
          "Stella giờ khởi động theo cùng một cách trên Windows, Mac và Linux, nên nếu bản cập nhật gặp trục trặc, cô tự quay về phiên bản tốt gần nhất ở mọi nơi.",
          "Trang HTML bạn mở trong Stella chỉ tải tệp của chính nó và internet công cộng, không gì khác từ máy tính hay mạng gia đình của bạn.",
          "Chế độ xem hoặc Ứng dụng ai đó chia sẻ với bạn không thể thấy Drive của bạn.",
          "Chế độ xem hoặc Ứng dụng từ liên kết được chia sẻ chỉ chạy sau khi bạn nhấn \"Chạy\".",
          "Stella có thể xóa Chế độ xem và Ứng dụng cho bạn. Chúng vào \"Đã xóa gần đây\", nơi bạn có thể khôi phục.",
          "Chế độ xem có hoạt ảnh tốn ít điện hơn nhiều, kể cả sau khi bạn đóng chúng.",
          "Các ứng dụng đi kèm Stella không bao giờ xóa vĩnh viễn tệp của bạn mà không hỏi. Tệp sẽ vào Thùng rác của máy tính.",
          "Tệp Drive bạn dùng trong bất kỳ ứng dụng nào sẽ ở lại trên máy tính, và những tệp mà phiên bản trước lỡ để chỉ trực tuyến sẽ quay về.",
          "Trên Linux, bản cập nhật cần khởi động lại sẽ tự áp dụng khi bạn vắng mặt, thay vì chờ bạn nhấn \"Cập nhật\".",
          "Stella vẽ nhanh hơn và dùng ít bộ nhớ hơn khi rảnh.",
          "Hoạt ảnh Stella ở đầu cửa sổ không còn nhấp nháy khi cô đang làm việc.",
        ],
      },
      th: {
        title: "อัปเดตที่มาถึงเอง และเพลงที่เริ่มได้ในแตะเดียว",
        summary: "อัปเดตตอนนี้มาถึงพร้อมใช้และมักสลับเข้าได้โดยไม่ต้องรีสตาร์ต และเพลงเริ่มได้ในแตะเดียวพร้อมเปลี่ยนเพลงอย่างนุ่มนวล",
        highlights: [
          { title: "อัปเดตในหนึ่งวินาที", text: "อัปเดตมาถึงเป็นแอปที่เสร็จสมบูรณ์ ไม่ต้องติดตั้งหรือบิลด์อะไรบนคอมพิวเตอร์ของคุณ อัปเดตที่เปลี่ยนแค่สิ่งที่คุณเห็นจะสลับเข้าหน้าต่างที่เปิดอยู่ทันที ส่วนที่เหลือรีสตาร์ตในราวหนึ่งวินาที" },
          { title: "เพลงเริ่มได้ในแตะเดียว", text: "แตะแนวเพลงแล้วเพลงจะเล่นทันที ปุ่มควบคุมอยู่ที่เดิมเสมอ แต่ละเพลงจะค่อย ๆ เปลี่ยนไปเพลงถัดไป \"เพลงก่อนหน้า\" พาคุณย้อนกลับ และในหน้าต่างแคบ คลังเพลงของคุณจะเปิดจากด้านขวา" },
        ],
        more: [
          "แอปและไฟล์ที่ Stella เปิดให้คุณจะยังทำงานต่อแม้ Stella จะปิดไปโดยไม่คาดคิด งานที่ยังไม่ได้บันทึกจึงไม่หาย",
          "เมื่อคุณขอให้ Stella ทำสิ่งเดียวกันหลายวัน Stella จะเสนอทำให้คุณตามกำหนดเวลา และถ้าเปิด Always-on Stella ไว้ Stella จะตั้งค่าให้เอง",
          "มุมมอง HTML ในแชตแสดงตัวอย่างจริงของหน้าเว็บเสมอ",
          "Stella เริ่มทำงานแบบเดียวกันบน Windows, Mac และ Linux แล้ว ถ้าอัปเดตทำงานผิดปกติ Stella จะกลับไปใช้เวอร์ชันล่าสุดที่ดีเองได้ทุกที่",
          "หน้า HTML ที่คุณเปิดใน Stella โหลดได้เฉพาะไฟล์ของตัวเองและอินเทอร์เน็ตสาธารณะ ไม่มีอย่างอื่นจากคอมพิวเตอร์หรือเครือข่ายในบ้านของคุณ",
          "มุมมองหรือแอปที่มีคนแชร์ให้คุณมองไม่เห็น Drive ของคุณ",
          "มุมมองหรือแอปจากลิงก์ที่แชร์จะทำงานก็ต่อเมื่อคุณกด \"เรียกใช้\" แล้วเท่านั้น",
          "Stella ลบมุมมองและแอปให้คุณได้ โดยจะไปอยู่ที่ \"ลบล่าสุด\" ซึ่งคุณกู้คืนได้",
          "มุมมองที่มีแอนิเมชันใช้พลังงานน้อยลงมาก แม้หลังจากคุณปิดไปแล้ว",
          "แอปที่มาพร้อม Stella จะไม่ลบไฟล์ของคุณถาวรโดยไม่ถามก่อน ไฟล์จะไปอยู่ในถังขยะของคอมพิวเตอร์",
          "ไฟล์ใน Drive ที่คุณใช้ในแอปใดก็ตามจะอยู่บนคอมพิวเตอร์ของคุณ และไฟล์ที่เวอร์ชันก่อนหน้าทำให้เป็นแบบออนไลน์อย่างเดียวโดยไม่ตั้งใจจะกลับมา",
          "บน Linux อัปเดตที่ต้องรีสตาร์ตจะติดตั้งเองตอนที่คุณไม่อยู่ แทนที่จะรอให้คุณกด \"อัปเดต\"",
          "Stella วาดหน้าจอได้เร็วขึ้นและใช้หน่วยความจำน้อยลงตอนว่าง",
          "แอนิเมชัน Stella ที่ด้านบนของหน้าต่างไม่กะพริบอีกแล้วขณะที่ Stella ทำงาน",
        ],
      },
      he: {
        title: "עדכונים שפשוט מגיעים, ומוזיקה בנגיעה",
        summary: "עדכונים מגיעים עכשיו מוכנים ולעיתים קרובות נכנסים בלי הפעלה מחדש, והמוזיקה מתחילה בנגיעה ועוברת בהדרגה משיר לשיר.",
        highlights: [
          { title: "עדכונים בשנייה", text: "עדכונים מגיעים כאפליקציה מוכנה, בלי שום דבר להתקין או לבנות במחשב שלך. עדכונים שמשנים רק את מה שרואים נכנסים לחלון הפתוח; השאר מופעלים מחדש בתוך כשנייה." },
          { title: "המוזיקה מתחילה בנגיעה", text: "נוגעים בז׳אנר והוא מתחיל להתנגן, והפקדים נשארים במקומם. כל שיר עובר בהדרגה לשיר הבא, \"השיר הקודם\" מחזיר אחורה, ובחלון צר הספרייה שלך נפתחת מימין." },
        ],
        more: [
          "אפליקציות וקבצים ש-Stella פותחת בשבילך ממשיכים לרוץ גם אם היא נסגרת במפתיע, כך שעבודה שלא נשמרה לא הולכת לאיבוד.",
          "כשמבקשים מ-Stella את אותו הדבר בכמה ימים, היא מציעה לעשות אותו בשבילך לפי לוח זמנים. כש-Always-on Stella מופעל, היא מגדירה את זה בעצמה.",
          "תצוגות HTML בצ׳אט מציגות תמיד תצוגה מקדימה אמיתית של הדף.",
          "Stella מופעלת עכשיו באותה דרך ב-Windows, ב-Mac וב-Linux, כך שאם עדכון מתנהג לא כראוי, היא חוזרת לבד לגרסה האחרונה שעבדה, בכל מקום.",
          "דפי HTML שפותחים ב-Stella טוענים רק את הקבצים שלהם ואת האינטרנט הציבורי, ושום דבר אחר מהמחשב או מהרשת הביתית שלך.",
          "תצוגה או אפליקציה שמישהו משתף איתך לא יכולה לראות את ה-Drive שלך.",
          "תצוגה או אפליקציה מקישור משותף רצה רק אחרי שלוחצים \"הפעלה\".",
          "Stella יכולה למחוק בשבילך תצוגות ואפליקציות. הן עוברות ל\"נמחקו לאחרונה\", ומשם אפשר לשחזר אותן.",
          "תצוגות עם אנימציות צורכות הרבה פחות חשמל, גם אחרי שסוגרים אותן.",
          "אפליקציות שמגיעות עם Stella אף פעם לא מוחקות את הקבצים שלך לצמיתות בלי לשאול. הקבצים עוברים לאשפה של המחשב.",
          "קבצי Drive שאתה משתמש בהם בכל אפליקציה נשארים במחשב, וקבצים שגרסה קודמת השאירה בטעות רק באינטרנט חוזרים.",
          "ב-Linux, עדכון שדורש הפעלה מחדש נכנס לבד כשאתה לא ליד המחשב, במקום לחכות שתלחץ \"עדכן\".",
          "Stella מציירת מהר יותר וצורכת פחות זיכרון כשהיא במנוחה.",
          "האנימציה של Stella בראש החלון כבר לא מהבהבת בזמן שהיא עובדת.",
        ],
      },
    },
  },
  {
    date: "2026-12-11",
    release: 104,
    at: "2026-12-11T11:18:11.277Z",
    title: "Files in one place, and Stella says what she's doing",
    summary: "Files opens with search and what you opened last on any device, and while Stella works she says what she's doing.",
    tags: ["New", "Improvements", "Fixes"],
    demos: [
      { id: "files-home", label: "Pressing Files under the message box opens search on top, Recently opened, files and Views; typing lis finds Lisbon files and the Lisbon trip View." },
      { id: "working-labels", label: "After a request, Stella's working bubble reads Checking my notes, Checking your Drive, Starting a task and Filing that away, then she replies." },
    ],
    highlights: [
      { title: "Files is the one place", text: "Search on top, then the five things you opened last on any of your devices, your files and your Views.", demo: "files-home" },
      { title: "Stella says what she's doing", text: "Instead of Thinking, you see what she's on, like Checking my notes or Checking your Drive.", demo: "working-labels" },
    ],
    more: [
      "The row under the message box is now Files, Stella, Email, Music and your Apps. Stella's menu there holds Record screen and the switches for her pet, live voice and reading replies aloud.",
      "Open a View or App someone shared with you and take it into your own Stella, even when you install Stella from its link.",
      "Moving a file inside your Drive folder now moves it in your Drive, instead of adding a new file and putting the old one in Recently deleted.",
      "On Windows, Keep on this computer shows up right after Stella starts or wakes.",
      "Google accounts on the free plan or Google AI Plus now work in Stella, on Gemini 4 Hydrogen.",
      "If a new version misbehaves, Stella goes back to the last good one without touching your data, and an update can no longer get stuck on Preparing.",
      "Erase Memory works every time, also when you're signed out, and merging notes from two computers no longer leaves tasks behind.",
      "Several things that slowed Stella down are fixed.",
      "Charts and small apps inside a reply always draw now, with no placeholder bars, and say so if they can't.",
      "Connecting ChatGPT works again.",
      "If a model you picked isn't part of your plan, Stella answers in the cloud with her own model instead of failing.",
    ],
    translations: {
      es: {
        title: "Archivos en un solo lugar, y Stella dice lo que está haciendo",
        summary: "Archivos se abre con la búsqueda y lo último que abriste en cualquier dispositivo, y mientras Stella trabaja dice lo que está haciendo.",
        highlights: [
          { title: "Archivos lo reúne todo", text: "Arriba la búsqueda, luego las cinco cosas que abriste por última vez en cualquiera de tus dispositivos, tus archivos y tus Vistas.", demo: "files-home" },
          { title: "Stella dice lo que está haciendo", text: "En lugar de «Pensando», ves en qué está, como «Consultando mis notas» o «Revisando tu Drive».", demo: "working-labels" },
        ],
        more: [
          "La fila bajo el cuadro de mensaje ahora es Archivos, Stella, Correo, Música y tus Apps. El menú de Stella ahí tiene «Grabar pantalla» y los interruptores de su mascota, «Voz en tiempo real» y «Leer las respuestas en voz alta».",
          "Abre una Vista o App que alguien compartió contigo y llévatela a tu propia Stella, incluso si instalas Stella desde su enlace.",
          "Mover un archivo dentro de tu carpeta de Drive ahora lo mueve en tu Drive, en vez de añadir uno nuevo y dejar el antiguo en «Eliminados recientemente».",
          "En Windows, «Conservar en este ordenador» aparece justo después de que Stella se inicie o se reactive.",
          "Las cuentas de Google con el plan gratuito o Google AI Plus ya funcionan en Stella, con Gemini 4 Hydrogen.",
          "Si una versión nueva falla, Stella vuelve a la última que funcionaba sin tocar tus datos, y una actualización ya no puede quedarse atascada en «Preparando».",
          "«Borrar la memoria» funciona siempre, también sin sesión iniciada, y unir notas de dos ordenadores ya no deja tareas atrás.",
          "Se han corregido varias cosas que hacían más lenta a Stella.",
          "Los gráficos y las pequeñas apps dentro de una respuesta ahora siempre se dibujan, sin barras de relleno, y avisan si no pueden.",
          "Conectar ChatGPT vuelve a funcionar.",
          "Si un modelo que elegiste no está en tu plan, Stella responde en la nube con su propio modelo en lugar de fallar.",
        ],
      },
      fr: {
        title: "Fichiers en un seul endroit, et Stella dit ce qu'elle fait",
        summary: "Fichiers s'ouvre sur la recherche et ce que vous avez ouvert en dernier sur n'importe quel appareil, et pendant qu'elle travaille, Stella dit ce qu'elle fait.",
        highlights: [
          { title: "Fichiers réunit tout", text: "La recherche en haut, puis les cinq derniers éléments ouverts sur n'importe lequel de vos appareils, vos fichiers et vos Vues.", demo: "files-home" },
          { title: "Stella dit ce qu'elle fait", text: "Au lieu de « Je réfléchis », vous voyez ce qu'elle fait, comme « Je consulte mes notes » ou « Je regarde ton Drive ».", demo: "working-labels" },
        ],
        more: [
          "La rangée sous la zone de message devient Fichiers, Stella, E-mail, Musique et vos Apps. Le menu de Stella y regroupe « Enregistrer l’écran » et les interrupteurs de son compagnon, « Voix en direct » et « Lire les réponses à voix haute ».",
          "Ouvrez une Vue ou une App qu'on vous a partagée et ajoutez-la à votre propre Stella, même si vous installez Stella depuis son lien.",
          "Déplacer un fichier dans votre dossier Drive le déplace désormais dans votre Drive, au lieu d'ajouter un nouveau fichier et de mettre l'ancien dans « Récemment supprimés ».",
          "Sous Windows, « Conserver sur cet ordinateur » apparaît dès que Stella démarre ou sort de veille.",
          "Les comptes Google avec l'offre gratuite ou Google AI Plus fonctionnent maintenant dans Stella, avec Gemini 4 Hydrogen.",
          "Si une nouvelle version pose problème, Stella revient à la dernière qui fonctionnait sans toucher à vos données, et une mise à jour ne peut plus rester bloquée sur « Préparation ».",
          "« Effacer la mémoire » fonctionne à chaque fois, même déconnecté, et fusionner les notes de deux ordinateurs ne laisse plus de tâches de côté.",
          "Plusieurs choses qui ralentissaient Stella sont corrigées.",
          "Les graphiques et petites apps dans une réponse s'affichent désormais toujours, sans barres provisoires, et le signalent s'ils n'y arrivent pas.",
          "La connexion à ChatGPT fonctionne à nouveau.",
          "Si un modèle que vous avez choisi ne fait pas partie de votre forfait, Stella répond dans le cloud avec son propre modèle au lieu d'échouer.",
        ],
      },
      de: {
        title: "Dateien an einem Ort, und Stella sagt, was sie gerade tut",
        summary: "Dateien öffnet mit der Suche und dem, was du zuletzt auf irgendeinem Gerät geöffnet hast, und während Stella arbeitet, sagt sie, was sie tut.",
        highlights: [
          { title: "Dateien ist der eine Ort", text: "Oben die Suche, dann die fünf Dinge, die du zuletzt auf einem deiner Geräte geöffnet hast, deine Dateien und deine Ansichten.", demo: "files-home" },
          { title: "Stella sagt, was sie gerade tut", text: "Statt „Denke nach“ siehst du, woran sie gerade ist, etwa „Schaue in meine Notizen“ oder „Schaue in dein Drive“.", demo: "working-labels" },
        ],
        more: [
          "Die Leiste unter dem Nachrichtenfeld zeigt jetzt Dateien, Stella, E-Mail, Musik und deine Apps. Stellas Menü dort enthält „Bildschirm aufnehmen“ und die Schalter für ihren Begleiter, „Live-Sprachgespräch“ und „Antworten vorlesen“.",
          "Öffne eine Ansicht oder App, die jemand mit dir geteilt hat, und übernimm sie in deine eigene Stella, auch wenn du Stella über ihren Link installierst.",
          "Eine Datei in deinem Drive-Ordner zu verschieben, verschiebt sie jetzt auch in deinem Drive, statt eine neue Datei anzulegen und die alte in „Zuletzt gelöscht“ zu legen.",
          "Unter Windows erscheint „Auf diesem Computer behalten“ direkt, nachdem Stella startet oder aufwacht.",
          "Google-Konten ohne bezahltes Abo oder mit Google AI Plus funktionieren jetzt in Stella, mit Gemini 4 Hydrogen.",
          "Macht eine neue Version Probleme, kehrt Stella zur letzten funktionierenden zurück, ohne deine Daten anzufassen, und ein Update bleibt nicht mehr bei „Wird vorbereitet“ hängen.",
          "„Erinnerung löschen“ funktioniert jedes Mal, auch wenn du abgemeldet bist, und beim Zusammenführen von Notizen zweier Computer bleiben keine Aufgaben mehr zurück.",
          "Mehrere Dinge, die Stella ausgebremst haben, sind behoben.",
          "Diagramme und kleine Apps in einer Antwort werden jetzt immer gezeichnet, ohne Platzhalterbalken, und sagen Bescheid, wenn es nicht klappt.",
          "ChatGPT verbinden funktioniert wieder.",
          "Ist ein Modell, das du gewählt hast, nicht in deinem Abo enthalten, antwortet Stella in der Cloud mit ihrem eigenen Modell, statt zu scheitern.",
        ],
      },
      it: {
        title: "File in un solo posto, e Stella dice cosa sta facendo",
        summary: "File si apre con la ricerca e con ciò che hai aperto per ultimo su qualsiasi dispositivo, e mentre lavora Stella dice cosa sta facendo.",
        highlights: [
          { title: "File è l'unico posto", text: "In alto la ricerca, poi le ultime cinque cose che hai aperto su uno qualsiasi dei tuoi dispositivi, i tuoi file e le tue Viste.", demo: "files-home" },
          { title: "Stella dice cosa sta facendo", text: "Invece di «Sto pensando», vedi a cosa sta lavorando, come «Consulto i miei appunti» o «Controllo il tuo Drive».", demo: "working-labels" },
        ],
        more: [
          "La fila sotto la casella dei messaggi ora è File, Stella, Email, Musica e le tue App. Lì il menu di Stella contiene «Registra schermo» e gli interruttori per la sua mascotte, «Voce dal vivo» e «Leggi le risposte ad alta voce».",
          "Apri una Vista o un'App che qualcuno ha condiviso con te e portala nella tua Stella, anche se installi Stella dal suo link.",
          "Spostare un file nella cartella di Drive ora lo sposta anche nel tuo Drive, invece di aggiungere un nuovo file e mettere il vecchio in «Eliminati di recente».",
          "Su Windows, «Conserva su questo computer» compare subito dopo che Stella si avvia o si riattiva.",
          "Gli account Google con il piano gratuito o Google AI Plus ora funzionano in Stella, con Gemini 4 Hydrogen.",
          "Se una nuova versione dà problemi, Stella torna all'ultima che funzionava senza toccare i tuoi dati, e un aggiornamento non può più bloccarsi su «Preparazione».",
          "«Cancella la memoria» funziona sempre, anche quando non hai eseguito l'accesso, e unire gli appunti di due computer non lascia più indietro attività.",
          "Sono state risolte diverse cose che rallentavano Stella.",
          "Grafici e piccole app dentro una risposta ora si disegnano sempre, senza barre segnaposto, e lo dicono se non ci riescono.",
          "Collegare ChatGPT funziona di nuovo.",
          "Se un modello che hai scelto non è incluso nel tuo piano, Stella risponde nel cloud con il proprio modello invece di dare errore.",
        ],
      },
      pt: {
        title: "Arquivos em um só lugar, e a Stella diz o que está fazendo",
        summary: "Arquivos abre com a pesquisa e o que você abriu por último em qualquer dispositivo, e enquanto trabalha a Stella diz o que está fazendo.",
        highlights: [
          { title: "Arquivos reúne tudo", text: "A pesquisa no topo, depois as cinco últimas coisas que você abriu em qualquer um dos seus dispositivos, seus arquivos e suas Visualizações.", demo: "files-home" },
          { title: "A Stella diz o que está fazendo", text: "Em vez de «Pensando», você vê o que ela está fazendo, como «Consultando minhas anotações» ou «Verificando seu Drive».", demo: "working-labels" },
        ],
        more: [
          "A fileira abaixo da caixa de mensagem agora tem Arquivos, Stella, E-mail, Música e seus Apps. O menu da Stella ali traz «Gravar ecrã» e as chaves do mascote dela, «Voz ao vivo» e «Ler as respostas em voz alta».",
          "Abra uma Visualização ou App que alguém compartilhou com você e leve para a sua própria Stella, mesmo quando você instala a Stella pelo link.",
          "Mover um arquivo dentro da pasta do Drive agora o move no seu Drive, em vez de criar um arquivo novo e pôr o antigo em «Apagados recentemente».",
          "No Windows, «Manter neste computador» aparece logo depois que a Stella inicia ou desperta.",
          "Contas Google no plano gratuito ou no Google AI Plus agora funcionam na Stella, com o Gemini 4 Hydrogen.",
          "Se uma versão nova der problema, a Stella volta para a última que funcionava sem mexer nos seus dados, e uma atualização não pode mais travar em «Preparando».",
          "«Apagar a memória» funciona sempre, mesmo sem sessão iniciada, e juntar anotações de dois computadores não deixa mais tarefas para trás.",
          "Várias coisas que deixavam a Stella lenta foram corrigidas.",
          "Gráficos e pequenos apps dentro de uma resposta agora sempre aparecem, sem barras provisórias, e avisam quando não conseguem.",
          "Conectar o ChatGPT voltou a funcionar.",
          "Se um modelo que você escolheu não faz parte do seu plano, a Stella responde na nuvem com o próprio modelo em vez de falhar.",
        ],
      },
      nl: {
        title: "Bestanden op één plek, en Stella zegt wat ze doet",
        summary: "Bestanden opent met zoeken en wat je het laatst opende op welk apparaat dan ook, en terwijl Stella werkt, zegt ze wat ze doet.",
        highlights: [
          { title: "Bestanden is de plek voor alles", text: "Bovenaan zoeken, dan de vijf dingen die je het laatst opende op een van je apparaten, je bestanden en je Weergaven.", demo: "files-home" },
          { title: "Stella zegt wat ze doet", text: "In plaats van 'Nadenken' zie je waar ze mee bezig is, zoals 'Mijn notities bekijken' of 'Check je Drive'.", demo: "working-labels" },
        ],
        more: [
          "De rij onder het berichtvak is nu Bestanden, Stella, E-mail, Muziek en je Apps. Stella's menu daar bevat 'Scherm opnemen' en de schakelaars voor haar maatje, 'Live spraak' en 'Antwoorden voorlezen'.",
          "Open een Weergave of App die iemand met je heeft gedeeld en neem die over in je eigen Stella, ook als je Stella via de link installeert.",
          "Een bestand verplaatsen in je Drive-map verplaatst het nu ook in je Drive, in plaats van een nieuw bestand toe te voegen en het oude in 'Onlangs verwijderd' te zetten.",
          "Op Windows verschijnt 'Op deze computer bewaren' meteen nadat Stella start of ontwaakt.",
          "Google-accounts met het gratis abonnement of Google AI Plus werken nu in Stella, met Gemini 4 Hydrogen.",
          "Werkt een nieuwe versie niet goed, dan gaat Stella terug naar de laatste goede zonder aan je gegevens te komen, en een update blijft niet meer hangen op 'Voorbereiden'.",
          "'Geheugen wissen' werkt altijd, ook als je bent uitgelogd, en bij het samenvoegen van notities van twee computers blijven geen taken meer achter.",
          "Een aantal dingen die Stella vertraagden, zijn opgelost.",
          "Grafieken en kleine apps in een antwoord worden nu altijd getekend, zonder tijdelijke balken, en melden het als dat niet lukt.",
          "ChatGPT koppelen werkt weer.",
          "Zit een model dat je koos niet in je abonnement, dan antwoordt Stella in de cloud met haar eigen model in plaats van te mislukken.",
        ],
      },
      ru: {
        title: "Файлы в одном месте, и Stella говорит, чем занята",
        summary: "Файлы открываются с поиска и того, что вы открывали последним на любом устройстве, а во время работы Stella говорит, чем занята.",
        highlights: [
          { title: "Всё в Файлах", text: "Сверху поиск, затем пять последних открытых вещей с любого вашего устройства, ваши файлы и Представления.", demo: "files-home" },
          { title: "Stella говорит, чем занята", text: "Вместо «Думаю» видно, чем она занята, например «Просматриваю заметки» или «Проверяю твой Drive».", demo: "working-labels" },
        ],
        more: [
          "В ряду под полем сообщения теперь Файлы, Stella, Почта, Музыка и ваши Приложения. В меню Stella там есть «Запись экрана» и переключатели для её компаньона, «Живой голос» и «Читать ответы вслух».",
          "Откройте Представление или Приложение, которым с вами поделились, и добавьте его в свою Stella, даже если вы устанавливаете Stella по его ссылке.",
          "Перемещение файла внутри папки Drive теперь перемещает его и в Drive, а не создаёт новый файл, отправляя старый в «Недавно удалённые».",
          "В Windows пункт «Хранить на этом компьютере» появляется сразу после запуска или пробуждения Stella.",
          "Аккаунты Google на бесплатном тарифе или Google AI Plus теперь работают в Stella на Gemini 4 Hydrogen.",
          "Если новая версия работает плохо, Stella возвращается к последней рабочей, не трогая ваши данные, а обновление больше не может застрять на «Подготовка».",
          "«Стереть память» срабатывает всегда, даже когда вы не вошли в аккаунт, а объединение заметок с двух компьютеров больше не теряет задачи.",
          "Исправлено несколько вещей, которые замедляли Stella.",
          "Графики и небольшие приложения в ответе теперь всегда отрисовываются, без полосок-заглушек, а если не могут, говорят об этом.",
          "Подключение ChatGPT снова работает.",
          "Если выбранная вами модель не входит в ваш тариф, Stella отвечает в облаке своей моделью, а не выдаёт ошибку.",
        ],
      },
      ja: {
        title: "ファイルを一か所に、Stella が作業内容を伝えるように",
        summary: "ファイルは検索と、どのデバイスでも最後に開いたものから始まります。Stella は作業中に何をしているかを伝えます。",
        highlights: [
          { title: "ファイルがひとつの場所に", text: "上に検索、その下にどのデバイスでも最後に開いた 5 件、ファイル、ビューが並びます。", demo: "files-home" },
          { title: "Stella が今していることを伝えます", text: "「考え中」の代わりに、「メモを確認中」や「Driveを確認中」のように何をしているかが表示されます。", demo: "working-labels" },
        ],
        more: [
          "メッセージ欄の下の列は、ファイル、Stella、メール、ミュージック、アプリになりました。そこにある Stella のメニューには「画面を録画」と、ペット、「ライブ音声」、「返信を読み上げる」のスイッチがあります。",
          "誰かが共有したビューやアプリを開いて、自分の Stella に取り込めます。そのリンクから Stella をインストールした場合も同じです。",
          "Drive フォルダ内でファイルを移動すると、Drive 内でも移動されるようになりました。新しいファイルが追加され、古いほうが「最近削除した項目」に入ることはもうありません。",
          "Windows で、Stella の起動直後やスリープ解除直後から「このコンピュータに保持する」が表示されます。",
          "無料プランまたは Google AI Plus の Google アカウントが、Stella で Gemini 4 Hydrogen を使って動くようになりました。",
          "新しいバージョンに問題があれば、Stella はデータに触れずに最後に正常だったバージョンへ戻ります。アップデートが「準備中」で止まることもなくなりました。",
          "「メモリを消去」はサインアウト中も含めて毎回動作し、2 台のパソコンのメモを統合してもタスクが取り残されなくなりました。",
          "Stella の動作を遅くしていたいくつかの問題を修正しました。",
          "返信内のグラフや小さなアプリが、仮のバーを出さずに必ず描画されるようになり、描画できない場合はそう伝えます。",
          "ChatGPT との接続が再び動作するようになりました。",
          "選んだモデルがプランに含まれていない場合、Stella はエラーにせず、クラウドで自分のモデルを使って答えます。",
        ],
      },
      "zh-Hans": {
        title: "文件集中在一处，Stella 也会说出她在做什么",
        summary: "文件一打开就是搜索和你在任何设备上最近打开的内容；Stella 工作时会告诉你她在做什么。",
        highlights: [
          { title: "一切都在文件里", text: "顶部是搜索，下面是你在任意设备上最近打开的五项、你的文件和你的视图。", demo: "files-home" },
          { title: "Stella 会说出她在做什么", text: "不再只显示“正在思考”，而是显示她正在做的事，比如“正在翻看我的笔记”或“正在查看你的 Drive”。", demo: "working-labels" },
        ],
        more: [
          "消息框下方的一排现在是文件、Stella、邮件、音乐和你的应用。其中 Stella 的菜单里有“录制屏幕”，以及桌面伙伴、“实时语音”和“朗读回复”的开关。",
          "打开别人分享给你的视图或应用，就能把它加到你自己的 Stella 里，即使你是通过它的链接安装的 Stella。",
          "在 Drive 文件夹里移动文件，现在会在 Drive 中同样移动，而不是新增一个文件并把旧文件放进“最近删除”。",
          "在 Windows 上，Stella 启动或唤醒后会立即显示“保留在这台电脑上”。",
          "使用免费套餐或 Google AI Plus 的 Google 账号现在可以在 Stella 中使用，搭配 Gemini 4 Hydrogen。",
          "如果新版本出问题，Stella 会退回上一个正常的版本，不动你的数据；更新也不会再卡在“正在准备”。",
          "“清除记忆”每次都能生效，未登录时也一样；合并两台电脑的笔记时也不会再漏掉任务。",
          "修复了几处拖慢 Stella 的问题。",
          "回复中的图表和小应用现在总能画出来，不再显示占位条，画不出来时也会说明。",
          "连接 ChatGPT 又能用了。",
          "如果你选的模型不在你的套餐里，Stella 会在云端用她自己的模型回答，而不是直接失败。",
        ],
      },
      "zh-Hant": {
        title: "檔案集中在一處，Stella 也會說出她在做什麼",
        summary: "檔案一開啟就是搜尋和你在任何裝置上最近開啟的內容；Stella 工作時會告訴你她在做什麼。",
        highlights: [
          { title: "一切都在檔案裡", text: "頂端是搜尋，下面是你在任一裝置上最近開啟的五項、你的檔案和你的檢視。", demo: "files-home" },
          { title: "Stella 會說出她在做什麼", text: "不再只顯示「正在思考」，而是顯示她正在做的事，例如「正在翻看我的筆記」或「正在查看你的 Drive」。", demo: "working-labels" },
        ],
        more: [
          "訊息框下方的一排現在是檔案、Stella、郵件、音樂和你的應用程式。其中 Stella 的選單裡有「錄製螢幕」，以及桌面夥伴、「即時語音」和「朗讀回覆」的開關。",
          "開啟別人分享給你的檢視或應用程式，就能把它加到你自己的 Stella 裡，即使你是透過它的連結安裝 Stella。",
          "在 Drive 資料夾裡移動檔案，現在會在 Drive 中同樣移動，而不是新增一個檔案並把舊檔案放進「最近刪除」。",
          "在 Windows 上，Stella 啟動或喚醒後會立即顯示「保留在這台電腦上」。",
          "使用免費方案或 Google AI Plus 的 Google 帳號現在可以在 Stella 中使用，搭配 Gemini 4 Hydrogen。",
          "如果新版本出問題，Stella 會退回上一個正常的版本，不動你的資料；更新也不會再卡在「正在準備」。",
          "「清除記憶」每次都能生效，未登入時也一樣；合併兩台電腦的筆記時也不會再漏掉任務。",
          "修正了幾處拖慢 Stella 的問題。",
          "回覆中的圖表和小應用程式現在一定會畫出來，不再顯示佔位條，畫不出來時也會說明。",
          "連結 ChatGPT 又能用了。",
          "如果你選的模型不在你的方案裡，Stella 會在雲端用她自己的模型回答，而不是直接失敗。",
        ],
      },
      ko: {
        title: "한곳에 모인 파일, 그리고 지금 하는 일을 알려 주는 Stella",
        summary: "파일을 열면 검색과 어느 기기에서든 마지막으로 연 항목이 먼저 보이고, Stella는 작업하는 동안 무엇을 하는지 알려 줍니다.",
        highlights: [
          { title: "파일 하나면 됩니다", text: "맨 위에 검색, 그 아래 어느 기기에서든 마지막으로 연 다섯 항목, 내 파일과 뷰가 있습니다.", demo: "files-home" },
          { title: "Stella가 하는 일을 알려 줍니다", text: "'생각 중' 대신 '메모 확인 중'이나 'Drive 확인 중'처럼 지금 하고 있는 일이 보입니다.", demo: "working-labels" },
        ],
        more: [
          "메시지 입력란 아래 줄은 이제 파일, Stella, 이메일, 음악, 앱입니다. 거기 있는 Stella 메뉴에는 '화면 녹화'와 펫, '실시간 음성', '답변 소리 내어 읽기' 스위치가 있습니다.",
          "다른 사람이 공유한 뷰나 앱을 열어 내 Stella로 가져올 수 있습니다. 그 링크로 Stella를 설치한 경우에도 됩니다.",
          "Drive 폴더 안에서 파일을 옮기면 이제 Drive에서도 옮겨집니다. 새 파일이 추가되고 이전 파일이 '최근 삭제된 항목'으로 가는 일은 없습니다.",
          "Windows에서 Stella가 시작되거나 절전에서 깨어나자마자 '이 컴퓨터에 보관'이 표시됩니다.",
          "무료 요금제나 Google AI Plus의 Google 계정을 이제 Stella에서 Gemini 4 Hydrogen으로 쓸 수 있습니다.",
          "새 버전에 문제가 있으면 Stella가 데이터를 건드리지 않고 마지막으로 잘 되던 버전으로 돌아가며, 업데이트가 '준비 중'에서 멈추는 일도 없습니다.",
          "'메모리 지우기'가 로그아웃 상태에서도 매번 작동하고, 두 컴퓨터의 메모를 합칠 때 작업이 빠지지 않습니다.",
          "Stella를 느리게 만들던 여러 문제를 고쳤습니다.",
          "답변 안의 차트와 작은 앱이 이제 자리 표시 막대 없이 항상 그려지고, 그릴 수 없으면 그렇다고 알려 줍니다.",
          "ChatGPT 연결이 다시 됩니다.",
          "선택한 모델이 요금제에 포함되지 않으면 Stella가 실패하는 대신 클라우드에서 자체 모델로 답합니다.",
        ],
      },
      pl: {
        title: "Pliki w jednym miejscu, a Stella mówi, co robi",
        summary: "Pliki otwierają się z wyszukiwaniem i ostatnio otwieranymi rzeczami z każdego urządzenia, a Stella podczas pracy mówi, co robi.",
        highlights: [
          { title: "Wszystko w Plikach", text: "Na górze wyszukiwanie, potem pięć rzeczy ostatnio otwieranych na którymkolwiek z twoich urządzeń, twoje pliki i Widoki.", demo: "files-home" },
          { title: "Stella mówi, co robi", text: "Zamiast „Myślę” widzisz, czym się zajmuje, na przykład „Sprawdzam notatki” albo „Sprawdzam twój Drive”.", demo: "working-labels" },
        ],
        more: [
          "Rząd pod polem wiadomości to teraz Pliki, Stella, E-mail, Muzyka i twoje Aplikacje. Menu Stelli zawiera tam „Nagraj ekran” oraz przełączniki jej towarzyszki, „Rozmowa głosowa na żywo” i „Czytaj odpowiedzi na głos”.",
          "Otwórz Widok lub Aplikację, które ktoś ci udostępnił, i przenieś je do swojej Stelli, nawet gdy instalujesz Stellę z ich linku.",
          "Przeniesienie pliku w folderze Drive przenosi go teraz także w Drive, zamiast dodawać nowy plik i wrzucać stary do „Ostatnio usunięte”.",
          "W Windows opcja „Przechowuj na tym komputerze” pojawia się zaraz po uruchomieniu lub wybudzeniu Stelli.",
          "Konta Google w darmowym planie lub z Google AI Plus działają teraz w Stelli, na Gemini 4 Hydrogen.",
          "Jeśli nowa wersja źle działa, Stella wraca do ostatniej dobrej, nie ruszając twoich danych, a aktualizacja nie może już utknąć na „Przygotowywanie”.",
          "„Wymaż pamięć” działa za każdym razem, także po wylogowaniu, a łączenie notatek z dwóch komputerów nie gubi już zadań.",
          "Naprawiono kilka rzeczy, które spowalniały Stellę.",
          "Wykresy i małe aplikacje w odpowiedzi zawsze się teraz rysują, bez zastępczych pasków, a jeśli nie mogą, mówią o tym.",
          "Łączenie z ChatGPT znów działa.",
          "Jeśli wybrany model nie wchodzi w twój plan, Stella odpowiada w chmurze własnym modelem zamiast zgłaszać błąd.",
        ],
      },
      sv: {
        title: "Filer på ett ställe, och Stella säger vad hon gör",
        summary: "Filer öppnas med sök och det du öppnade senast på vilken enhet som helst, och medan Stella arbetar säger hon vad hon gör.",
        highlights: [
          { title: "Filer samlar allt", text: "Sök överst, sedan de fem saker du öppnade senast på någon av dina enheter, dina filer och dina Vyer.", demo: "files-home" },
          { title: "Stella säger vad hon gör", text: "I stället för ”Tänker” ser du vad hon håller på med, som ”Kollar mina anteckningar” eller ”Kollar din Drive”.", demo: "working-labels" },
        ],
        more: [
          "Raden under meddelanderutan är nu Filer, Stella, E-post, Musik och dina Appar. Stellas meny där har ”Spela in skärmen” och reglagen för hennes husdjur, ”Live-röst” och ”Läs upp svar”.",
          "Öppna en Vy eller App som någon delat med dig och ta in den i din egen Stella, även när du installerar Stella från dess länk.",
          "Att flytta en fil i din Drive-mapp flyttar den nu i din Drive, i stället för att lägga till en ny fil och lägga den gamla i ”Nyligen raderade”.",
          "På Windows syns ”Behåll på den här datorn” direkt när Stella startar eller vaknar.",
          "Google-konton med gratisplanen eller Google AI Plus fungerar nu i Stella, med Gemini 4 Hydrogen.",
          "Om en ny version strular går Stella tillbaka till den senaste som fungerade utan att röra dina data, och en uppdatering kan inte längre fastna på ”Förbereder”.",
          "”Radera minne” fungerar varje gång, även när du är utloggad, och när anteckningar från två datorer slås ihop blir inga uppgifter kvar efter.",
          "Flera saker som gjorde Stella långsam är fixade.",
          "Diagram och små appar i ett svar ritas nu alltid, utan platshållarstaplar, och säger till om de inte kan.",
          "Att ansluta ChatGPT fungerar igen.",
          "Om en modell du valt inte ingår i din plan svarar Stella i molnet med sin egen modell i stället för att misslyckas.",
        ],
      },
      nb: {
        title: "Filer på ett sted, og Stella sier hva hun gjør",
        summary: "Filer åpner med søk og det du åpnet sist på hvilken som helst enhet, og mens Stella jobber, sier hun hva hun gjør.",
        highlights: [
          { title: "Filer samler alt", text: "Søk øverst, så de fem tingene du åpnet sist på en av enhetene dine, filene dine og Visningene dine.", demo: "files-home" },
          { title: "Stella sier hva hun gjør", text: "I stedet for «Tenker» ser du hva hun holder på med, som «Sjekker notatene mine» eller «Sjekker Drive-en din».", demo: "working-labels" },
        ],
        more: [
          "Raden under meldingsfeltet er nå Filer, Stella, E-post, Musikk og Appene dine. Stellas meny der har «Ta opp skjermen» og bryterne for kjæledyret hennes, «Live-stemme» og «Les opp svar».",
          "Åpne en Visning eller App noen har delt med deg, og ta den inn i din egen Stella, også når du installerer Stella fra lenken.",
          "Å flytte en fil i Drive-mappen flytter den nå i Drive, i stedet for å legge til en ny fil og legge den gamle i «Nylig slettet».",
          "På Windows vises «Behold på denne datamaskinen» rett etter at Stella starter eller våkner.",
          "Google-kontoer på gratisplanen eller Google AI Plus fungerer nå i Stella, med Gemini 4 Hydrogen.",
          "Hvis en ny versjon oppfører seg rart, går Stella tilbake til den siste som fungerte uten å røre dataene dine, og en oppdatering kan ikke lenger bli stående fast på «Forbereder».",
          "«Slett minne» virker hver gang, også når du er logget ut, og når notater fra to datamaskiner slås sammen, blir ingen oppgaver lenger liggende igjen.",
          "Flere ting som gjorde Stella treg, er fikset.",
          "Diagrammer og små apper i et svar tegnes nå alltid, uten plassholderstolper, og sier fra hvis de ikke klarer det.",
          "Å koble til ChatGPT fungerer igjen.",
          "Hvis en modell du valgte ikke er med i planen din, svarer Stella i skyen med sin egen modell i stedet for å feile.",
        ],
      },
      da: {
        title: "Filer ét sted, og Stella siger, hvad hun laver",
        summary: "Filer åbner med søgning og det, du åbnede sidst på en hvilken som helst enhed, og mens Stella arbejder, siger hun, hvad hun laver.",
        highlights: [
          { title: "Filer samler det hele", text: "Søgning øverst, så de fem ting, du åbnede sidst på en af dine enheder, dine filer og dine Visninger.", demo: "files-home" },
          { title: "Stella siger, hvad hun laver", text: "I stedet for \"Tænker\" ser du, hvad hun er i gang med, som \"Tjekker mine noter\" eller \"Tjekker dit Drive\".", demo: "working-labels" },
        ],
        more: [
          "Rækken under beskedfeltet er nu Filer, Stella, E-mail, Musik og dine Apps. Stellas menu der har \"Optag skærm\" og kontakterne til hendes kæledyr, \"Live-stemme\" og \"Læs svar op\".",
          "Åbn en Visning eller App, som nogen har delt med dig, og tag den med ind i din egen Stella, også når du installerer Stella fra dens link.",
          "Når du flytter en fil i din Drive-mappe, flyttes den nu i dit Drive, i stedet for at der tilføjes en ny fil, og den gamle havner i \"Nyligt slettet\".",
          "På Windows vises \"Behold på denne computer\" lige efter, at Stella starter eller vågner.",
          "Google-konti på gratisplanen eller Google AI Plus virker nu i Stella, med Gemini 4 Hydrogen.",
          "Hvis en ny version driller, går Stella tilbage til den seneste gode uden at røre dine data, og en opdatering kan ikke længere sidde fast på \"Forbereder\".",
          "\"Slet hukommelse\" virker hver gang, også når du er logget ud, og når noter fra to computere flettes, bliver der ikke længere opgaver tilbage.",
          "Flere ting, der gjorde Stella langsom, er rettet.",
          "Diagrammer og små apps i et svar tegnes nu altid, uden pladsholderbjælker, og siger til, hvis de ikke kan.",
          "Det virker igen at forbinde ChatGPT.",
          "Hvis en model, du har valgt, ikke er med i din plan, svarer Stella i skyen med sin egen model i stedet for at fejle.",
        ],
      },
      fi: {
        title: "Tiedostot yhdessä paikassa, ja Stella kertoo, mitä tekee",
        summary: "Tiedostot avautuu haulla ja sillä, mitä avasit viimeksi millä tahansa laitteella, ja työskennellessään Stella kertoo, mitä tekee.",
        highlights: [
          { title: "Kaikki Tiedostoissa", text: "Ylhäällä haku, sitten viisi viimeksi avaamaasi asiaa miltä tahansa laitteeltasi, tiedostosi ja Näkymäsi.", demo: "files-home" },
          { title: "Stella kertoo, mitä tekee", text: "”Mietitään” sijaan näet, mitä se on tekemässä, kuten ”Katsotaan muistiinpanojani” tai ”Tarkistan Drivesi”.", demo: "working-labels" },
        ],
        more: [
          "Viestikentän alla olevalla rivillä ovat nyt Tiedostot, Stella, Sähköposti, Musiikki ja Sovelluksesi. Stellan valikossa siellä ovat ”Tallenna näyttö” sekä kytkimet kumppanille, ”Live-ääni” ja ”Lue vastaukset ääneen”.",
          "Avaa Näkymä tai Sovellus, jonka joku on jakanut kanssasi, ja ota se omaan Stellaasi, myös kun asennat Stellan sen linkistä.",
          "Tiedoston siirtäminen Drive-kansiossa siirtää sen nyt myös Drivessa, eikä uutta tiedostoa enää lisätä ja vanhaa siirretä kohtaan ”Äskettäin poistetut”.",
          "Windowsissa ”Säilytä tällä tietokoneella” näkyy heti, kun Stella käynnistyy tai herää.",
          "Google-tilit ilmaisella tilauksella tai Google AI Plusilla toimivat nyt Stellassa, Gemini 4 Hydrogenilla.",
          "Jos uusi versio toimii huonosti, Stella palaa viimeisimpään toimivaan koskematta tietoihisi, eikä päivitys voi enää jumittua kohtaan ”Valmistellaan”.",
          "”Poista muisti” toimii joka kerta, myös uloskirjautuneena, eikä kahden tietokoneen muistiinpanojen yhdistäminen enää jätä tehtäviä pois.",
          "Useita Stellaa hidastaneita asioita on korjattu.",
          "Vastauksen kaaviot ja pienet sovellukset piirtyvät nyt aina, ilman paikkamerkkipalkkeja, ja kertovat, jos eivät pysty.",
          "ChatGPT:n yhdistäminen toimii taas.",
          "Jos valitsemasi malli ei kuulu tilaukseesi, Stella vastaa pilvessä omalla mallillaan sen sijaan, että epäonnistuisi.",
        ],
      },
      cs: {
        title: "Soubory na jednom místě a Stella říká, co dělá",
        summary: "Soubory se otevírají vyhledáváním a tím, co jste naposledy otevřeli na kterémkoli zařízení, a Stella při práci říká, co dělá.",
        highlights: [
          { title: "Všechno v Souborech", text: "Nahoře vyhledávání, pak pět věcí, které jste naposledy otevřeli na kterémkoli svém zařízení, vaše soubory a Zobrazení.", demo: "files-home" },
          { title: "Stella říká, co dělá", text: "Místo „Přemýšlím“ vidíte, na čem pracuje, třeba „Procházím poznámky“ nebo „Kontroluji tvůj Drive“.", demo: "working-labels" },
        ],
        more: [
          "Řada pod polem zprávy teď obsahuje Soubory, Stella, E-mail, Hudba a vaše Aplikace. Stellina nabídka tam má „Nahrát obrazovku“ a přepínače pro jejího společníka, „Živý hlas“ a „Číst odpovědi nahlas“.",
          "Otevřete Zobrazení nebo Aplikaci, které s vámi někdo sdílel, a převezměte je do své Stelly, i když Stellu instalujete z jejich odkazu.",
          "Přesunutí souboru ve složce Drive ho teď přesune i ve vašem Drive, místo aby se přidal nový soubor a starý skončil v „Nedávno smazané“.",
          "Ve Windows se „Uchovávat v tomto počítači“ objeví hned po spuštění nebo probuzení Stelly.",
          "Účty Google s bezplatným tarifem nebo Google AI Plus teď ve Stelle fungují, s Gemini 4 Hydrogen.",
          "Když nová verze zlobí, Stella se vrátí k poslední dobré, aniž by sáhla na vaše data, a aktualizace už nemůže uvíznout na „Připravuje se“.",
          "„Vymazat paměť“ funguje pokaždé, i když jste odhlášeni, a slučování poznámek ze dvou počítačů už nenechává úkoly za sebou.",
          "Opravili jsme několik věcí, které Stellu zpomalovaly.",
          "Grafy a malé aplikace v odpovědi se teď vždy vykreslí, bez zástupných pruhů, a když to nejde, řeknou to.",
          "Připojení ChatGPT zase funguje.",
          "Pokud vybraný model není ve vašem tarifu, Stella odpoví v cloudu vlastním modelem, místo aby selhala.",
        ],
      },
      el: {
        title: "Αρχεία σε ένα σημείο, και η Stella λέει τι κάνει",
        summary: "Τα Αρχεία ανοίγουν με αναζήτηση και ό,τι ανοίξατε τελευταίο σε οποιαδήποτε συσκευή, και ενώ δουλεύει, η Stella λέει τι κάνει.",
        highlights: [
          { title: "Όλα στα Αρχεία", text: "Αναζήτηση στην κορυφή, μετά τα πέντε τελευταία που ανοίξατε σε οποιαδήποτε συσκευή σας, τα αρχεία σας και οι Προβολές σας.", demo: "files-home" },
          { title: "Η Stella λέει τι κάνει", text: "Αντί για «Σκέφτομαι», βλέπετε με τι ασχολείται, όπως «Κοιτάζω τις σημειώσεις μου» ή «Ελέγχω το Drive σου».", demo: "working-labels" },
        ],
        more: [
          "Η σειρά κάτω από το πεδίο μηνύματος είναι πλέον Αρχεία, Stella, Email, Μουσική και οι Εφαρμογές σας. Το μενού της Stella εκεί έχει την «Εγγραφή οθόνης» και τους διακόπτες για τον σύντροφό της, τη «Ζωντανή φωνή» και την «Ανάγνωση απαντήσεων φωναχτά».",
          "Ανοίξτε μια Προβολή ή Εφαρμογή που μοιράστηκε κάποιος μαζί σας και φέρτε τη στη δική σας Stella, ακόμη κι αν εγκαθιστάτε τη Stella από τον σύνδεσμό της.",
          "Η μετακίνηση ενός αρχείου μέσα στον φάκελο του Drive το μετακινεί πλέον και στο Drive σας, αντί να προσθέτει νέο αρχείο και να βάζει το παλιό στα «Πρόσφατα διαγραμμένα».",
          "Στα Windows, η «Διατήρηση σε αυτόν τον υπολογιστή» εμφανίζεται μόλις η Stella ξεκινήσει ή ξυπνήσει.",
          "Οι λογαριασμοί Google με το δωρεάν πρόγραμμα ή το Google AI Plus λειτουργούν πλέον στη Stella, με το Gemini 4 Hydrogen.",
          "Αν μια νέα έκδοση δυσλειτουργεί, η Stella επιστρέφει στην τελευταία που λειτουργούσε χωρίς να αγγίξει τα δεδομένα σας, και μια ενημέρωση δεν μπορεί πια να κολλήσει στην «Προετοιμασία».",
          "Η «Διαγραφή μνήμης» λειτουργεί κάθε φορά, ακόμη και όταν έχετε αποσυνδεθεί, και η συγχώνευση σημειώσεων από δύο υπολογιστές δεν αφήνει πια εργασίες πίσω.",
          "Διορθώθηκαν αρκετά πράγματα που επιβράδυναν τη Stella.",
          "Τα γραφήματα και οι μικρές εφαρμογές μέσα σε μια απάντηση σχεδιάζονται πλέον πάντα, χωρίς μπάρες κράτησης θέσης, και το λένε αν δεν μπορούν.",
          "Η σύνδεση του ChatGPT λειτουργεί ξανά.",
          "Αν ένα μοντέλο που επιλέξατε δεν περιλαμβάνεται στο πρόγραμμά σας, η Stella απαντά στο cloud με το δικό της μοντέλο αντί να αποτύχει.",
        ],
      },
      tr: {
        title: "Dosyalar tek yerde, Stella da ne yaptığını söylüyor",
        summary: "Dosyalar, arama ve herhangi bir cihazda en son açtıklarınızla açılır; Stella da çalışırken ne yaptığını söyler.",
        highlights: [
          { title: "Her şey Dosyalar'da", text: "Üstte arama, ardından cihazlarınızın herhangi birinde en son açtığınız beş şey, dosyalarınız ve Görünümleriniz.", demo: "files-home" },
          { title: "Stella ne yaptığını söylüyor", text: "\"Düşünüyorum\" yerine, \"Notlarıma bakıyorum\" ya da \"Drive'ına bakıyorum\" gibi, ne üzerinde çalıştığını görürsünüz.", demo: "working-labels" },
        ],
        more: [
          "Mesaj kutusunun altındaki sıra artık Dosyalar, Stella, E-posta, Müzik ve Uygulamalarınız. Oradaki Stella menüsünde \"Ekranı kaydet\" ile masaüstü arkadaşı, \"Canlı ses\" ve \"Yanıtları sesli oku\" anahtarları bulunur.",
          "Birinin sizinle paylaştığı bir Görünüm veya Uygulamayı açıp kendi Stella'nıza alın; Stella'yı onun bağlantısından kursanız bile.",
          "Drive klasörünüzde bir dosyayı taşımak artık onu Drive'ınızda da taşıyor; yeni bir dosya eklenip eskisi \"Son silinenler\"e gitmiyor.",
          "Windows'ta \"Bu bilgisayarda tut\", Stella başlar ya da uyanır uyanmaz görünüyor.",
          "Ücretsiz plandaki veya Google AI Plus'taki Google hesapları artık Stella'da Gemini 4 Hydrogen ile çalışıyor.",
          "Yeni bir sürüm sorun çıkarırsa Stella, verilerinize dokunmadan çalışan son sürüme döner; güncelleme de artık \"Hazırlanıyor\"da takılı kalamaz.",
          "\"Belleği sil\" her seferinde çalışıyor, oturum kapalıyken bile; iki bilgisayardan notları birleştirmek de artık görevleri geride bırakmıyor.",
          "Stella'yı yavaşlatan birkaç şey düzeltildi.",
          "Bir yanıttaki grafikler ve küçük uygulamalar artık yer tutucu çubuklar olmadan her zaman çiziliyor, çizilemezse bunu söylüyor.",
          "ChatGPT bağlamak yeniden çalışıyor.",
          "Seçtiğiniz model planınızda yoksa Stella, hata vermek yerine bulutta kendi modeliyle yanıt verir.",
        ],
      },
      ro: {
        title: "Fișiere într-un singur loc, iar Stella spune ce face",
        summary: "Fișiere se deschide cu căutarea și cu ce ai deschis ultima dată pe orice dispozitiv, iar cât lucrează, Stella spune ce face.",
        highlights: [
          { title: "Totul în Fișiere", text: "Sus căutarea, apoi ultimele cinci lucruri deschise pe oricare dintre dispozitivele tale, fișierele tale și Vizualizările tale.", demo: "files-home" },
          { title: "Stella spune ce face", text: "În loc de „Mă gândesc”, vezi cu ce se ocupă, de exemplu „Îmi verific notițele” sau „Îți verific Drive-ul”.", demo: "working-labels" },
        ],
        more: [
          "Rândul de sub caseta de mesaj este acum Fișiere, Stella, E-mail, Muzică și Aplicațiile tale. Meniul Stellei de acolo are „Înregistrează ecranul” și comutatoarele pentru însoțitorul ei, „Voce live” și „Citește răspunsurile cu voce tare”.",
          "Deschide o Vizualizare sau o Aplicație pe care cineva a partajat-o cu tine și ia-o în propria ta Stella, chiar dacă instalezi Stella din linkul ei.",
          "Mutarea unui fișier în folderul Drive îl mută acum și în Drive, în loc să adauge un fișier nou și să-l pună pe cel vechi în „Șterse recent”.",
          "Pe Windows, „Păstrează pe acest computer” apare imediat după ce Stella pornește sau se trezește.",
          "Conturile Google cu planul gratuit sau Google AI Plus funcționează acum în Stella, cu Gemini 4 Hydrogen.",
          "Dacă o versiune nouă nu merge bine, Stella revine la ultima bună fără să-ți atingă datele, iar o actualizare nu mai poate rămâne blocată la „Se pregătește”.",
          "„Șterge memoria” funcționează de fiecare dată, și când nu ești conectat, iar unirea notițelor de pe două computere nu mai lasă sarcini pe dinafară.",
          "Am reparat mai multe lucruri care încetineau Stella.",
          "Graficele și aplicațiile mici dintr-un răspuns se desenează acum mereu, fără bare de umplutură, și spun dacă nu pot.",
          "Conectarea ChatGPT funcționează din nou.",
          "Dacă un model ales de tine nu face parte din planul tău, Stella răspunde în cloud cu propriul ei model, în loc să dea eroare.",
        ],
      },
      hu: {
        title: "Fájlok egy helyen, és a Stella elmondja, mit csinál",
        summary: "A Fájlok kereséssel és azzal nyílik, amit bármelyik eszközön utoljára megnyitottál, munka közben pedig a Stella elmondja, mit csinál.",
        highlights: [
          { title: "Minden a Fájlokban", text: "Felül keresés, alatta az öt dolog, amit utoljára nyitottál meg bármelyik eszközödön, a fájljaid és a Nézeteid.", demo: "files-home" },
          { title: "A Stella elmondja, mit csinál", text: "A „Gondolkodom” helyett azt látod, min dolgozik, például „Átnézem a jegyzeteimet” vagy „Megnézem a Drive-odat”.", demo: "working-labels" },
        ],
        more: [
          "Az üzenetmező alatti sor most Fájlok, Stella, E-mail, Zene és az Appjaid. A Stella menüjében ott van a „Képernyő rögzítése”, valamint a társa, az „Élő hang” és a „Válaszok felolvasása” kapcsolója.",
          "Nyiss meg egy Nézetet vagy Appot, amit valaki megosztott veled, és vedd át a saját Stelládba, akkor is, ha a Stellát annak linkjéről telepíted.",
          "Ha a Drive-mappádban áthelyezel egy fájlt, az most a Drive-odban is áthelyeződik, ahelyett hogy új fájl jönne létre, a régi pedig a „Nemrég töröltek” közé kerülne.",
          "Windowson a „Megtartás ezen a számítógépen” rögtön megjelenik, amikor a Stella elindul vagy felébred.",
          "Az ingyenes csomagú vagy Google AI Plus előfizetésű Google-fiókok mostantól működnek a Stellában, Gemini 4 Hydrogennel.",
          "Ha egy új verzió rosszul működik, a Stella visszatér az utolsó jóhoz az adataid érintése nélkül, és egy frissítés már nem akadhat el az „Előkészítés” lépésnél.",
          "A „Memória törlése” minden alkalommal működik, kijelentkezve is, és két számítógép jegyzeteinek egyesítése már nem hagy ki feladatokat.",
          "Több dolgot is kijavítottunk, ami lassította a Stellát.",
          "A válaszokban lévő diagramok és kis appok most mindig megjelennek, helyőrző sávok nélkül, és szólnak, ha nem sikerül.",
          "A ChatGPT csatlakoztatása újra működik.",
          "Ha a választott modell nem része az előfizetésednek, a Stella a felhőben a saját modelljével válaszol ahelyett, hogy hibát adna.",
        ],
      },
      ar: {
        title: "الملفات في مكان واحد، وStella تقول ما تفعله",
        summary: "تُفتح الملفات على البحث وعلى آخر ما فتحته على أي جهاز، وأثناء عملها تقول Stella ما تفعله.",
        highlights: [
          { title: "كل شيء في الملفات", text: "البحث في الأعلى، ثم آخر خمسة أشياء فتحتها على أي من أجهزتك، وملفاتك، والعروض الخاصة بك.", demo: "files-home" },
          { title: "Stella تقول ما تفعله", text: "بدلًا من «أفكّر»، ترى ما تعمل عليه، مثل «أراجع ملاحظاتي» أو «أتحقق من Drive».", demo: "working-labels" },
        ],
        more: [
          "صار الصف أسفل مربع الرسالة يضم الملفات وStella والبريد والموسيقى والتطبيقات الخاصة بك. وتضم قائمة Stella هناك «تسجيل الشاشة» ومفاتيح رفيقها و«المحادثة الصوتية المباشرة» و«قراءة الردود بصوت عالٍ».",
          "افتح عرضًا أو تطبيقًا شاركه أحدهم معك وأضفه إلى Stella الخاصة بك، حتى عندما تثبّت Stella من رابطه.",
          "صار نقل ملف داخل مجلد Drive ينقله في Drive أيضًا، بدلًا من إضافة ملف جديد ووضع القديم في «المحذوفة مؤخرًا».",
          "على Windows، يظهر «الاحتفاظ على هذا الكمبيوتر» فور بدء Stella أو استيقاظها.",
          "صارت حسابات Google على الخطة المجانية أو Google AI Plus تعمل في Stella، مع Gemini 4 Hydrogen.",
          "إذا تعطّل إصدار جديد، تعود Stella إلى آخر إصدار سليم دون المساس ببياناتك، ولم يعد التحديث يعلق عند «جارٍ التحضير».",
          "يعمل «مسح الذاكرة» في كل مرة، حتى بعد تسجيل الخروج، ولم يعد دمج الملاحظات من جهازين يُسقط أي مهام.",
          "أصلحنا عدة أمور كانت تُبطئ Stella.",
          "صارت الرسوم البيانية والتطبيقات الصغيرة داخل الرد تُرسم دائمًا، دون أشرطة مؤقتة، وتخبرك إن لم تستطع.",
          "عاد ربط ChatGPT يعمل.",
          "إذا لم يكن النموذج الذي اخترته ضمن خطتك، تجيب Stella من السحابة بنموذجها الخاص بدلًا من أن تفشل.",
        ],
      },
      hi: {
        title: "फ़ाइलें एक जगह, और Stella बताती है कि वह क्या कर रही है",
        summary: "फ़ाइलें खोज और किसी भी डिवाइस पर आख़िरी बार खोली गई चीज़ों के साथ खुलती हैं, और काम करते हुए Stella बताती है कि वह क्या कर रही है।",
        highlights: [
          { title: "सब कुछ फ़ाइलें में", text: "सबसे ऊपर खोज, फिर आपके किसी भी डिवाइस पर आख़िरी बार खोली गई पाँच चीज़ें, आपकी फ़ाइलें और आपके व्यू।", demo: "files-home" },
          { title: "Stella बताती है कि वह क्या कर रही है", text: "«सोच रही हूँ» की जगह आपको दिखता है कि वह किस काम में लगी है, जैसे «अपने नोट्स देख रही हूँ» या «आपका Drive देख रही हूँ»।", demo: "working-labels" },
        ],
        more: [
          "मैसेज बॉक्स के नीचे वाली पंक्ति में अब फ़ाइलें, Stella, ईमेल, संगीत और आपके ऐप्स हैं। वहाँ Stella के मेन्यू में «स्क्रीन रिकॉर्ड करें» और उसके साथी, «लाइव वॉइस» और «उत्तर ज़ोर से पढ़ें» के स्विच हैं।",
          "किसी का आपके साथ शेयर किया गया व्यू या ऐप खोलें और उसे अपनी Stella में ले आएँ, तब भी जब आप Stella उसी के लिंक से इंस्टॉल करें।",
          "Drive फ़ोल्डर में फ़ाइल मूव करने पर अब वह आपके Drive में भी मूव होती है, बजाय नई फ़ाइल जुड़ने और पुरानी के «हाल ही में मिटाए गए» में जाने के।",
          "Windows पर, Stella के शुरू होते या जागते ही «इस कंप्यूटर पर रखें» दिखने लगता है।",
          "फ़्री प्लान या Google AI Plus वाले Google खाते अब Stella में Gemini 4 Hydrogen पर काम करते हैं।",
          "अगर नया वर्शन गड़बड़ करे, तो Stella आपके डेटा को छुए बिना पिछले ठीक चलने वाले वर्शन पर लौट जाती है, और अपडेट अब «तैयार हो रहा है» पर अटक नहीं सकता।",
          "«मेमोरी मिटाएँ» हर बार काम करता है, साइन आउट होने पर भी, और दो कंप्यूटरों के नोट्स मिलाने पर अब कोई काम छूटता नहीं।",
          "Stella को धीमा करने वाली कई चीज़ें ठीक कर दी गई हैं।",
          "जवाब के अंदर चार्ट और छोटे ऐप अब हमेशा बनते हैं, बिना प्लेसहोल्डर बार के, और न बन पाएँ तो बता देते हैं।",
          "ChatGPT जोड़ना फिर से काम करता है।",
          "अगर आपका चुना हुआ मॉडल आपके प्लान में नहीं है, तो Stella नाकाम होने की बजाय क्लाउड में अपने मॉडल से जवाब देती है।",
        ],
      },
      id: {
        title: "Berkas di satu tempat, dan Stella memberi tahu apa yang sedang ia kerjakan",
        summary: "Berkas terbuka dengan pencarian dan yang terakhir Anda buka di perangkat mana pun, dan saat bekerja Stella memberi tahu apa yang sedang ia lakukan.",
        highlights: [
          { title: "Semua ada di Berkas", text: "Pencarian di atas, lalu lima hal yang terakhir Anda buka di perangkat mana pun, berkas Anda, dan Tampilan Anda.", demo: "files-home" },
          { title: "Stella memberi tahu apa yang ia lakukan", text: "Alih-alih \"Berpikir\", Anda melihat apa yang sedang ia kerjakan, seperti \"Memeriksa catatan saya\" atau \"Memeriksa Drive-mu\".", demo: "working-labels" },
        ],
        more: [
          "Baris di bawah kotak pesan kini berisi Berkas, Stella, Email, Musik, dan Aplikasi Anda. Menu Stella di sana berisi \"Rekam layar\" serta sakelar untuk pendampingnya, \"Suara langsung\", dan \"Bacakan balasan\".",
          "Buka Tampilan atau Aplikasi yang dibagikan seseorang kepada Anda dan bawa ke Stella Anda sendiri, bahkan saat Anda memasang Stella dari tautannya.",
          "Memindahkan berkas di dalam folder Drive kini memindahkannya juga di Drive Anda, bukan menambahkan berkas baru dan menaruh yang lama di \"Baru dihapus\".",
          "Di Windows, \"Simpan di komputer ini\" muncul tepat setelah Stella mulai atau bangun.",
          "Akun Google dengan paket gratis atau Google AI Plus kini berfungsi di Stella, dengan Gemini 4 Hydrogen.",
          "Jika versi baru bermasalah, Stella kembali ke versi terakhir yang baik tanpa menyentuh data Anda, dan pembaruan tidak bisa lagi macet di \"Menyiapkan\".",
          "\"Hapus memori\" selalu berhasil, juga saat Anda sudah keluar, dan menggabungkan catatan dari dua komputer tidak lagi meninggalkan tugas.",
          "Beberapa hal yang membuat Stella lambat sudah diperbaiki.",
          "Grafik dan aplikasi kecil di dalam balasan kini selalu tergambar, tanpa batang pengganti, dan memberi tahu jika tidak bisa.",
          "Menghubungkan ChatGPT berfungsi lagi.",
          "Jika model yang Anda pilih tidak termasuk dalam paket Anda, Stella menjawab di cloud dengan modelnya sendiri, bukan gagal.",
        ],
      },
      vi: {
        title: "Tệp ở một nơi, và Stella cho biết cô đang làm gì",
        summary: "Tệp mở ra với tìm kiếm và những gì bạn mở gần nhất trên bất kỳ thiết bị nào, và khi làm việc, Stella cho biết cô đang làm gì.",
        highlights: [
          { title: "Mọi thứ trong Tệp", text: "Tìm kiếm ở trên cùng, rồi năm thứ bạn mở gần nhất trên bất kỳ thiết bị nào của bạn, các tệp và Chế độ xem của bạn.", demo: "files-home" },
          { title: "Stella cho biết cô đang làm gì", text: "Thay vì \"Đang suy nghĩ\", bạn thấy cô đang làm gì, như \"Đang xem ghi chú của mình\" hay \"Đang xem Drive của bạn\".", demo: "working-labels" },
        ],
        more: [
          "Hàng dưới ô tin nhắn giờ gồm Tệp, Stella, Email, Âm nhạc và các Ứng dụng của bạn. Menu của Stella ở đó có \"Ghi màn hình\" cùng các công tắc cho bạn đồng hành của cô, \"Giọng nói trực tiếp\" và \"Đọc to câu trả lời\".",
          "Mở một Chế độ xem hoặc Ứng dụng ai đó đã chia sẻ với bạn và đưa vào Stella của riêng bạn, kể cả khi bạn cài Stella từ liên kết đó.",
          "Di chuyển tệp trong thư mục Drive giờ cũng di chuyển nó trong Drive của bạn, thay vì thêm một tệp mới và đưa tệp cũ vào \"Đã xóa gần đây\".",
          "Trên Windows, \"Giữ trên máy tính này\" xuất hiện ngay sau khi Stella khởi động hoặc thức dậy.",
          "Tài khoản Google dùng gói miễn phí hoặc Google AI Plus giờ dùng được trong Stella, với Gemini 4 Hydrogen.",
          "Nếu phiên bản mới gặp trục trặc, Stella quay về phiên bản tốt gần nhất mà không đụng đến dữ liệu của bạn, và bản cập nhật không còn bị kẹt ở \"Đang chuẩn bị\".",
          "\"Xóa bộ nhớ\" lần nào cũng hoạt động, kể cả khi bạn đã đăng xuất, và gộp ghi chú từ hai máy tính không còn bỏ sót việc.",
          "Đã sửa một số thứ làm Stella chậm đi.",
          "Biểu đồ và ứng dụng nhỏ trong câu trả lời giờ luôn được vẽ, không có thanh giữ chỗ, và sẽ báo nếu không vẽ được.",
          "Kết nối ChatGPT đã hoạt động trở lại.",
          "Nếu mô hình bạn chọn không thuộc gói của bạn, Stella trả lời trên đám mây bằng mô hình của cô thay vì báo lỗi.",
        ],
      },
      th: {
        title: "ไฟล์อยู่ในที่เดียว และ Stella บอกว่ากำลังทำอะไร",
        summary: "ไฟล์จะเปิดมาพร้อมการค้นหาและสิ่งที่คุณเปิดล่าสุดจากทุกอุปกรณ์ และระหว่างทำงาน Stella จะบอกว่ากำลังทำอะไรอยู่",
        highlights: [
          { title: "ทุกอย่างอยู่ในไฟล์", text: "ค้นหาอยู่ด้านบน ตามด้วยห้ารายการที่คุณเปิดล่าสุดจากอุปกรณ์ใดก็ได้ของคุณ ไฟล์ของคุณ และมุมมองของคุณ", demo: "files-home" },
          { title: "Stella บอกว่ากำลังทำอะไร", text: "แทนที่จะเป็น \"กำลังคิด\" คุณจะเห็นว่า Stella กำลังทำอะไรอยู่ เช่น \"กำลังเช็กบันทึก\" หรือ \"กำลังเช็ก Drive ของคุณ\"", demo: "working-labels" },
        ],
        more: [
          "แถวใต้ช่องข้อความตอนนี้มีไฟล์, Stella, อีเมล, เพลง และแอปของคุณ เมนูของ Stella ตรงนั้นมี \"บันทึกหน้าจอ\" และสวิตช์สำหรับสัตว์เลี้ยง, \"เสียงสด\" และ \"อ่านคำตอบออกเสียง\"",
          "เปิดมุมมองหรือแอปที่มีคนแชร์ให้คุณ แล้วนำเข้า Stella ของคุณเองได้ แม้จะติดตั้ง Stella จากลิงก์นั้นก็ตาม",
          "การย้ายไฟล์ในโฟลเดอร์ Drive ตอนนี้จะย้ายไฟล์นั้นใน Drive ของคุณด้วย แทนที่จะเพิ่มไฟล์ใหม่และย้ายไฟล์เดิมไปไว้ที่ \"ลบล่าสุด\"",
          "บน Windows \"เก็บไว้บนคอมพิวเตอร์เครื่องนี้\" จะแสดงทันทีหลัง Stella เริ่มทำงานหรือตื่นขึ้น",
          "บัญชี Google ที่ใช้แพ็กเกจฟรีหรือ Google AI Plus ใช้งานใน Stella ได้แล้ว ด้วย Gemini 4 Hydrogen",
          "หากเวอร์ชันใหม่ทำงานผิดปกติ Stella จะกลับไปใช้เวอร์ชันล่าสุดที่ดีโดยไม่แตะข้อมูลของคุณ และการอัปเดตจะไม่ค้างที่ \"กำลังเตรียม\" อีก",
          "\"ลบหน่วยความจำ\" ใช้ได้ทุกครั้ง แม้ตอนออกจากระบบ และการรวมบันทึกจากคอมพิวเตอร์สองเครื่องจะไม่ทำให้งานตกหล่นอีก",
          "แก้ไขหลายอย่างที่ทำให้ Stella ช้าลงแล้ว",
          "แผนภูมิและแอปเล็ก ๆ ในคำตอบจะแสดงผลเสมอ ไม่มีแถบตัวยึดตำแหน่ง และจะบอกหากแสดงไม่ได้",
          "การเชื่อมต่อ ChatGPT ใช้งานได้อีกครั้ง",
          "หากโมเดลที่คุณเลือกไม่อยู่ในแพ็กเกจของคุณ Stella จะตอบบนคลาวด์ด้วยโมเดลของตัวเองแทนการล้มเหลว",
        ],
      },
      he: {
        title: "קבצים במקום אחד, ו-Stella אומרת מה היא עושה",
        summary: "קבצים נפתח עם חיפוש ועם מה שפתחת לאחרונה בכל מכשיר, ובזמן ש-Stella עובדת היא אומרת מה היא עושה.",
        highlights: [
          { title: "הכול בקבצים", text: "חיפוש למעלה, אחריו חמשת הדברים שפתחת לאחרונה בכל אחד מהמכשירים שלך, הקבצים שלך והתצוגות שלך.", demo: "files-home" },
          { title: "Stella אומרת מה היא עושה", text: "במקום \"חושבת\" רואים במה היא עסוקה, למשל \"בודקת בהערות שלי\" או \"בודקת את ה-Drive שלך\".", demo: "working-labels" },
        ],
        more: [
          "השורה מתחת לתיבת ההודעה היא עכשיו קבצים, Stella, דוא״ל, מוזיקה והאפליקציות שלך. בתפריט של Stella שם יש \"הקלטת מסך\" ומתגים למלווה שלה, \"שיחה קולית חיה\" ו\"הקראת תשובות\".",
          "פתח תצוגה או אפליקציה שמישהו שיתף איתך והכנס אותה ל-Stella שלך, גם כשאתה מתקין את Stella מהקישור שלה.",
          "העברת קובץ בתוך תיקיית ה-Drive מעבירה אותו עכשיו גם ב-Drive שלך, במקום להוסיף קובץ חדש ולשים את הישן ב\"נמחקו לאחרונה\".",
          "ב-Windows, \"שמירה במחשב הזה\" מופיע מיד אחרי ש-Stella מופעלת או מתעוררת.",
          "חשבונות Google בתוכנית החינמית או ב-Google AI Plus עובדים עכשיו ב-Stella, עם Gemini 4 Hydrogen.",
          "אם גרסה חדשה מתנהגת לא כראוי, Stella חוזרת לאחרונה שעבדה בלי לגעת בנתונים שלך, ועדכון כבר לא יכול להיתקע על \"בהכנה\".",
          "\"מחיקת הזיכרון\" עובדת בכל פעם, גם כשאתה מנותק, ומיזוג הערות משני מחשבים כבר לא משאיר משימות מאחור.",
          "תוקנו כמה דברים שהאטו את Stella.",
          "תרשימים ואפליקציות קטנות בתוך תשובה מצוירים עכשיו תמיד, בלי פסים זמניים, ואומרים אם הם לא מצליחים.",
          "חיבור ChatGPT עובד שוב.",
          "אם מודל שבחרת לא כלול בתוכנית שלך, Stella עונה בענן עם המודל שלה במקום להיכשל.",
        ],
      },
    },
  },  {
    date: "2026-12-11",
    release: 103.1,
    at: "2026-12-11T06:53:11.984Z",
    title: "Stella starts reliably on Windows",
    summary: "On some Windows computers, Stella could be closed during her first start after an update and go back to an older version, where messages in an existing chat failed. That's fixed.",
    tags: ["Fixes"],
    highlights: [
      {
        title: "Starts reliably on Windows",
        text: "Stella is no longer closed during a slow first start after an update on some Windows computers. If your computer went back to an older version and messages in a chat started failing, it moves to this version and the chat answers again.",
      },
    ],
  },  {
    date: "2026-12-10",
    release: 103,
    at: "2026-12-10T21:12:27.968Z",
    title: "Drive that saves space, and safer updates",
    summary: "Files from your other computers stay in the cloud until you open them, and every update is checked to start before it goes in.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Drive keeps space free", text: "Large files from your other computers now stay in the cloud until you or Stella open them, then download by themselves. Choose Keep on this computer for anything you want here all the time, or Save as… to make a copy." },
      { title: "Updates that check themselves", text: "Updates, changes Stella makes to herself and changes from your other computers now go in only once Stella has checked that they start. If a version still won't start, Stella goes back to the last one that did, by itself." },
    ],
    more: [
      "Stella finds things from your earlier conversations better, even from part of a word, a typo or a word that only sounds the same.",
      "The system's window buttons no longer come back on Stella's main window.",
      "On Windows, Stella no longer keeps your processor busy after her window has been left in the background.",
      "Music makes one song each time you press Start, and skip moves to the next one right away.",
    ],
    translations: {
      es: {
        title: "Un Drive que ahorra espacio y actualizaciones más seguras",
        summary: "Los archivos de tus otros ordenadores se quedan en la nube hasta que los abres, y cada actualización se comprueba antes de aplicarse.",
        highlights: [
          { title: "Drive deja espacio libre", text: "Los archivos grandes de tus otros ordenadores ahora se quedan en la nube hasta que tú o Stella los abrís, y entonces se descargan solos. Elige «Mantener en este ordenador» para lo que quieras tener siempre aquí, o «Guardar como…» para hacer una copia." },
          { title: "Actualizaciones que se comprueban solas", text: "Las actualizaciones, los cambios que Stella se hace a sí misma y los cambios de tus otros ordenadores ahora solo se aplican cuando Stella ha comprobado que arrancan. Si aun así una versión no arranca, Stella vuelve sola a la última que sí lo hizo." },
        ],
        more: [
          "Stella encuentra mejor lo que hablasteis antes, aunque busques solo parte de una palabra, con una errata o con una palabra que suena parecido.",
          "Los botones de ventana del sistema ya no vuelven a aparecer en la ventana principal de Stella.",
          "En Windows, Stella ya no mantiene ocupado el procesador después de dejar su ventana en segundo plano.",
          "Música crea una canción cada vez que pulsas Empezar, y saltar pasa a la siguiente al instante.",
        ],
      },
      fr: {
        title: "Un Drive qui libère de la place, et des mises à jour plus sûres",
        summary: "Les fichiers de vos autres ordinateurs restent dans le cloud jusqu'à ce que vous les ouvriez, et chaque mise à jour est vérifiée avant d'être appliquée.",
        highlights: [
          { title: "Drive libère de la place", text: "Les gros fichiers de vos autres ordinateurs restent désormais dans le cloud jusqu'à ce que vous ou Stella les ouvriez, puis se téléchargent d'eux-mêmes. Choisissez « Garder sur cet ordinateur » pour ce que vous voulez toujours avoir ici, ou « Enregistrer sous… » pour en faire une copie." },
          { title: "Des mises à jour qui se vérifient", text: "Les mises à jour, les changements que Stella s'apporte elle-même et ceux venant de vos autres ordinateurs ne s'appliquent plus qu'une fois que Stella a vérifié qu'ils démarrent. Si une version ne démarre toujours pas, Stella revient d'elle-même à la dernière qui fonctionnait." },
        ],
        more: [
          "Stella retrouve mieux ce qui s'est dit dans vos conversations passées, même à partir d'un bout de mot, d'une faute de frappe ou d'un mot qui se prononce pareil.",
          "Les boutons de fenêtre du système ne réapparaissent plus sur la fenêtre principale de Stella.",
          "Sous Windows, Stella n'occupe plus votre processeur une fois sa fenêtre laissée en arrière-plan.",
          "Musique crée un morceau à chaque appui sur Démarrer, et passer au suivant est immédiat.",
        ],
      },
      de: {
        title: "Ein Drive, der Platz spart, und sicherere Updates",
        summary: "Dateien von deinen anderen Computern bleiben in der Cloud, bis du sie öffnest, und jedes Update wird vor dem Einspielen geprüft.",
        highlights: [
          { title: "Drive hält Platz frei", text: "Große Dateien von deinen anderen Computern bleiben jetzt in der Cloud, bis du oder Stella sie öffnet, und laden sich dann von selbst herunter. Wähle „Auf diesem Computer behalten“ für alles, was immer hier sein soll, oder „Sichern unter…“ für eine Kopie." },
          { title: "Updates, die sich selbst prüfen", text: "Updates, Änderungen, die Stella an sich selbst vornimmt, und Änderungen von deinen anderen Computern werden jetzt erst übernommen, wenn Stella geprüft hat, dass sie starten. Startet eine Version trotzdem nicht, kehrt Stella von selbst zur letzten zurück, die funktioniert hat." },
        ],
        more: [
          "Stella findet Dinge aus früheren Gesprächen besser, auch über einen Wortteil, einen Tippfehler oder ein Wort, das nur ähnlich klingt.",
          "Die Fensterknöpfe des Systems tauchen im Hauptfenster von Stella nicht mehr wieder auf.",
          "Unter Windows hält Stella den Prozessor nicht mehr beschäftigt, nachdem ihr Fenster im Hintergrund lag.",
          "Musik macht pro Start ein Lied, und Überspringen geht sofort zum nächsten.",
        ],
      },
      it: {
        title: "Un Drive che fa spazio e aggiornamenti più sicuri",
        summary: "I file degli altri tuoi computer restano nel cloud finché non li apri, e ogni aggiornamento viene controllato prima di essere applicato.",
        highlights: [
          { title: "Drive lascia spazio libero", text: "I file grandi degli altri tuoi computer ora restano nel cloud finché tu o Stella non li aprite, poi si scaricano da soli. Scegli «Tieni su questo computer» per ciò che vuoi sempre qui, oppure «Salva con nome…» per farne una copia." },
          { title: "Aggiornamenti che si controllano da soli", text: "Gli aggiornamenti, le modifiche che Stella fa a se stessa e quelle dagli altri tuoi computer ora vengono applicati solo dopo che Stella ha verificato che si avviano. Se una versione comunque non si avvia, Stella torna da sola all'ultima che funzionava." },
        ],
        more: [
          "Stella ritrova meglio ciò che vi siete detti nelle conversazioni passate, anche da una parte di parola, un refuso o una parola che suona simile.",
          "I pulsanti della finestra di sistema non ricompaiono più sulla finestra principale di Stella.",
          "Su Windows, Stella non tiene più occupato il processore dopo che la sua finestra è rimasta in secondo piano.",
          "Musica crea un brano per ogni Avvia, e il salto passa subito al successivo.",
        ],
      },
      pt: {
        title: "Um Drive que poupa espaço e atualizações mais seguras",
        summary: "Os arquivos dos seus outros computadores ficam na nuvem até você abri-los, e cada atualização é verificada antes de entrar.",
        highlights: [
          { title: "O Drive deixa espaço livre", text: "Arquivos grandes dos seus outros computadores agora ficam na nuvem até você ou a Stella abri-los, e então são baixados sozinhos. Escolha «Manter neste computador» para o que você quer sempre aqui, ou «Salvar como…» para fazer uma cópia." },
          { title: "Atualizações que se verificam sozinhas", text: "As atualizações, as alterações que a Stella faz em si mesma e as que vêm dos seus outros computadores agora só entram depois de a Stella verificar que iniciam. Se ainda assim uma versão não iniciar, a Stella volta sozinha para a última que funcionou." },
        ],
        more: [
          "A Stella encontra melhor o que foi dito em conversas anteriores, mesmo a partir de parte de uma palavra, de um erro de digitação ou de uma palavra que soa parecido.",
          "Os botões de janela do sistema não voltam mais a aparecer na janela principal da Stella.",
          "No Windows, a Stella não mantém mais o processador ocupado depois que a janela dela fica em segundo plano.",
          "A Música cria uma faixa a cada Iniciar, e pular vai para a próxima na hora.",
        ],
      },
      nl: {
        title: "Een Drive die ruimte bespaart, en veiligere updates",
        summary: "Bestanden van je andere computers blijven in de cloud tot je ze opent, en elke update wordt gecontroleerd voordat die erin gaat.",
        highlights: [
          { title: "Drive houdt ruimte vrij", text: "Grote bestanden van je andere computers blijven nu in de cloud tot jij of Stella ze opent, en worden dan vanzelf gedownload. Kies 'Op deze computer houden' voor wat je hier altijd wilt hebben, of 'Opslaan als…' voor een kopie." },
          { title: "Updates die zichzelf controleren", text: "Updates, wijzigingen die Stella aan zichzelf maakt en wijzigingen van je andere computers gaan er nu pas in als Stella heeft gecontroleerd dat ze starten. Start een versie toch niet, dan gaat Stella vanzelf terug naar de laatste die wel werkte." },
        ],
        more: [
          "Stella vindt dingen uit eerdere gesprekken beter terug, ook met een deel van een woord, een tikfout of een woord dat alleen hetzelfde klinkt.",
          "De vensterknoppen van het systeem verschijnen niet meer opnieuw in het hoofdvenster van Stella.",
          "Op Windows houdt Stella je processor niet meer bezig nadat haar venster op de achtergrond heeft gestaan.",
          "Muziek maakt één nummer per Start, en overslaan gaat meteen naar het volgende.",
        ],
      },
      ru: {
        title: "Drive, который экономит место, и более надёжные обновления",
        summary: "Файлы с других ваших компьютеров остаются в облаке, пока вы их не откроете, а каждое обновление проверяется перед установкой.",
        highlights: [
          { title: "Drive освобождает место", text: "Большие файлы с других ваших компьютеров теперь остаются в облаке, пока вы или Stella их не откроете, а затем скачиваются сами. Выберите «Хранить на этом компьютере» для того, что нужно здесь всегда, или «Сохранить как…», чтобы сделать копию." },
          { title: "Обновления, которые проверяют себя", text: "Обновления, изменения, которые Stella вносит в себя, и изменения с других ваших компьютеров теперь применяются только после того, как Stella проверит, что они запускаются. Если версия всё же не запустится, Stella сама вернётся к последней рабочей." },
        ],
        more: [
          "Stella лучше находит сказанное в прошлых разговорах, даже по части слова, с опечаткой или по слову, которое звучит похоже.",
          "Системные кнопки окна больше не появляются снова в главном окне Stella.",
          "В Windows Stella больше не загружает процессор после того, как её окно побыло в фоне.",
          "Музыка создаёт одну песню на каждое нажатие «Старт», а пропуск сразу переходит к следующей.",
        ],
      },
      ja: {
        title: "容量を節約する Drive と、より安全なアップデート",
        summary: "ほかのパソコンのファイルは開くまでクラウドに置かれ、アップデートは適用前に起動できるか確認されます。",
        highlights: [
          { title: "Drive が空き容量を確保", text: "ほかのパソコンの大きなファイルは、あなたや Stella が開くまでクラウドに置かれ、開くと自動でダウンロードされます。いつも手元に置きたいものは「このパソコンに保持」、コピーを作るなら「名前を付けて保存…」を選べます。" },
          { title: "自分で確認するアップデート", text: "アップデート、Stella が自分自身に加える変更、ほかのパソコンからの変更は、Stella が起動を確認してから適用されるようになりました。それでも起動しないバージョンがあれば、Stella は最後に動いたバージョンへ自動で戻ります。" },
        ],
        more: [
          "Stella は過去の会話から探し物を見つけやすくなりました。単語の一部や打ち間違い、音が似ているだけの言葉でも見つかります。",
          "システムのウィンドウボタンが Stella のメインウィンドウに再び表示されることはなくなりました。",
          "Windows で、ウィンドウをバックグラウンドに置いたあとも Stella がプロセッサを使い続けることはなくなりました。",
          "ミュージックは「開始」1 回につき 1 曲を作り、スキップするとすぐ次の曲に移ります。",
        ],
      },
      "zh-Hans": {
        title: "节省空间的 Drive，以及更安全的更新",
        summary: "来自你其他电脑的文件会留在云端，直到你打开它们；每次更新在生效前都会先检查能否启动。",
        highlights: [
          { title: "Drive 帮你腾出空间", text: "来自你其他电脑的大文件现在会留在云端，直到你或 Stella 打开时才自动下载。想一直保留在本机的，选择“保留在此电脑上”；想要副本，选择“另存为…”。" },
          { title: "会自我检查的更新", text: "更新、Stella 对自己所做的改动，以及来自你其他电脑的改动，现在都要等 Stella 确认能启动后才会生效。如果某个版本仍无法启动，Stella 会自动退回到上一个能正常运行的版本。" },
        ],
        more: [
          "Stella 能更好地从以往的对话中找到内容，即使只输入词的一部分、有错别字，或只是读音相近的词。",
          "系统的窗口按钮不会再重新出现在 Stella 的主窗口上。",
          "在 Windows 上，Stella 的窗口放到后台后不会再一直占用处理器。",
          "音乐每按一次“开始”生成一首歌，跳过会立即播放下一首。",
        ],
      },
      "zh-Hant": {
        title: "節省空間的 Drive，以及更安全的更新",
        summary: "來自你其他電腦的檔案會留在雲端，直到你開啟它們；每次更新在套用前都會先檢查能否啟動。",
        highlights: [
          { title: "Drive 幫你騰出空間", text: "來自你其他電腦的大型檔案現在會留在雲端，直到你或 Stella 開啟時才自動下載。想一直保留在本機的，選擇「保留在此電腦上」；想要副本，選擇「另存新檔…」。" },
          { title: "會自我檢查的更新", text: "更新、Stella 對自己所做的變更，以及來自你其他電腦的變更，現在都要等 Stella 確認能啟動後才會套用。如果某個版本仍無法啟動，Stella 會自動退回到上一個能正常運作的版本。" },
        ],
        more: [
          "Stella 能更好地從以往的對話中找到內容，即使只輸入詞的一部分、有錯字，或只是讀音相近的詞。",
          "系統的視窗按鈕不會再重新出現在 Stella 的主視窗上。",
          "在 Windows 上，Stella 的視窗放到背景後不會再一直占用處理器。",
          "音樂每按一次「開始」產生一首歌，跳過會立即播放下一首。",
        ],
      },
      ko: {
        title: "공간을 아끼는 Drive와 더 안전한 업데이트",
        summary: "다른 컴퓨터의 파일은 열 때까지 클라우드에 남아 있고, 모든 업데이트는 적용 전에 실행되는지 확인합니다.",
        highlights: [
          { title: "Drive가 공간을 비워 둡니다", text: "다른 컴퓨터의 큰 파일은 이제 사용자나 Stella가 열 때까지 클라우드에 남아 있다가 열면 자동으로 다운로드됩니다. 항상 여기에 두고 싶은 파일은 '이 컴퓨터에 보관'을, 사본이 필요하면 '다른 이름으로 저장…'을 선택하세요." },
          { title: "스스로 확인하는 업데이트", text: "업데이트, Stella가 스스로에게 하는 변경, 다른 컴퓨터에서 온 변경은 이제 Stella가 실행되는지 확인한 뒤에만 적용됩니다. 그래도 실행되지 않는 버전이 있으면 Stella가 마지막으로 잘 실행된 버전으로 스스로 돌아갑니다." },
        ],
        more: [
          "Stella가 지난 대화에서 내용을 더 잘 찾습니다. 단어 일부, 오타, 소리만 비슷한 단어로도 찾을 수 있습니다.",
          "시스템 창 버튼이 Stella 기본 창에 다시 나타나지 않습니다.",
          "Windows에서 Stella 창을 백그라운드에 둔 뒤에도 프로세서를 계속 쓰는 문제가 해결되었습니다.",
          "음악은 시작을 누를 때마다 한 곡을 만들고, 건너뛰기는 바로 다음 곡으로 넘어갑니다.",
        ],
      },
      pl: {
        title: "Drive, który oszczędza miejsce, i bezpieczniejsze aktualizacje",
        summary: "Pliki z twoich innych komputerów zostają w chmurze, dopóki ich nie otworzysz, a każda aktualizacja jest sprawdzana przed wprowadzeniem.",
        highlights: [
          { title: "Drive zostawia wolne miejsce", text: "Duże pliki z twoich innych komputerów zostają teraz w chmurze, dopóki ty lub Stella ich nie otworzycie, a wtedy same się pobierają. Wybierz „Zachowaj na tym komputerze” dla tego, co ma być tu zawsze, albo „Zapisz jako…”, żeby zrobić kopię." },
          { title: "Aktualizacje, które same się sprawdzają", text: "Aktualizacje, zmiany, które Stella wprowadza w sobie, i zmiany z twoich innych komputerów trafiają teraz do niej dopiero, gdy Stella sprawdzi, że się uruchamiają. Jeśli wersja mimo to się nie uruchomi, Stella sama wróci do ostatniej, która działała." },
        ],
        more: [
          "Stella lepiej znajduje rzeczy z wcześniejszych rozmów, nawet po fragmencie słowa, z literówką albo po słowie, które tylko podobnie brzmi.",
          "Systemowe przyciski okna nie pojawiają się już ponownie w głównym oknie Stelli.",
          "W Windows Stella nie obciąża już procesora po tym, jak jej okno pozostawało w tle.",
          "Muzyka tworzy jeden utwór na każde naciśnięcie Start, a pominięcie od razu przechodzi do następnego.",
        ],
      },
      sv: {
        title: "En Drive som sparar utrymme, och säkrare uppdateringar",
        summary: "Filer från dina andra datorer ligger kvar i molnet tills du öppnar dem, och varje uppdatering kontrolleras innan den går in.",
        highlights: [
          { title: "Drive håller utrymme fritt", text: "Stora filer från dina andra datorer ligger nu kvar i molnet tills du eller Stella öppnar dem, och laddas sedan ner av sig själva. Välj ”Behåll på den här datorn” för det du alltid vill ha här, eller ”Spara som…” för en kopia." },
          { title: "Uppdateringar som kontrollerar sig själva", text: "Uppdateringar, ändringar som Stella gör i sig själv och ändringar från dina andra datorer går nu in först när Stella har kontrollerat att de startar. Om en version ändå inte startar går Stella själv tillbaka till den senaste som fungerade." },
        ],
        more: [
          "Stella hittar bättre saker från tidigare samtal, även från en del av ett ord, ett stavfel eller ett ord som bara låter likadant.",
          "Systemets fönsterknappar dyker inte längre upp igen i Stellas huvudfönster.",
          "På Windows håller Stella inte längre processorn sysselsatt efter att hennes fönster legat i bakgrunden.",
          "Musik gör en låt per Start, och hoppa över går direkt till nästa.",
        ],
      },
      nb: {
        title: "En Drive som sparer plass, og tryggere oppdateringer",
        summary: "Filer fra de andre datamaskinene dine blir liggende i skyen til du åpner dem, og hver oppdatering sjekkes før den tas i bruk.",
        highlights: [
          { title: "Drive holder plass ledig", text: "Store filer fra de andre datamaskinene dine blir nå liggende i skyen til du eller Stella åpner dem, og lastes da ned av seg selv. Velg «Behold på denne datamaskinen» for det du alltid vil ha her, eller «Lagre som…» for å lage en kopi." },
          { title: "Oppdateringer som sjekker seg selv", text: "Oppdateringer, endringer Stella gjør i seg selv og endringer fra de andre datamaskinene dine tas nå i bruk først når Stella har sjekket at de starter. Hvis en versjon likevel ikke starter, går Stella selv tilbake til den siste som fungerte." },
        ],
        more: [
          "Stella finner bedre igjen ting fra tidligere samtaler, også fra en del av et ord, en skrivefeil eller et ord som bare høres likt ut.",
          "Systemets vindusknapper dukker ikke lenger opp igjen i Stellas hovedvindu.",
          "På Windows holder ikke Stella lenger prosessoren opptatt etter at vinduet hennes har ligget i bakgrunnen.",
          "Musikk lager én sang per Start, og hopp over går rett til neste.",
        ],
      },
      da: {
        title: "Et Drive, der sparer plads, og sikrere opdateringer",
        summary: "Filer fra dine andre computere bliver i skyen, indtil du åbner dem, og hver opdatering tjekkes, før den tages i brug.",
        highlights: [
          { title: "Drive holder plads fri", text: "Store filer fra dine andre computere bliver nu i skyen, indtil du eller Stella åbner dem, og downloades så af sig selv. Vælg \"Behold på denne computer\" til det, du altid vil have her, eller \"Gem som…\" for at lave en kopi." },
          { title: "Opdateringer, der tjekker sig selv", text: "Opdateringer, ændringer, Stella laver i sig selv, og ændringer fra dine andre computere tages nu først i brug, når Stella har tjekket, at de starter. Hvis en version alligevel ikke starter, går Stella selv tilbage til den seneste, der virkede." },
        ],
        more: [
          "Stella finder bedre ting fra tidligere samtaler, også ud fra en del af et ord, en tastefejl eller et ord, der bare lyder ens.",
          "Systemets vinduesknapper dukker ikke længere op igen i Stellas hovedvindue.",
          "På Windows holder Stella ikke længere processoren beskæftiget, efter at hendes vindue har ligget i baggrunden.",
          "Musik laver én sang pr. Start, og spring over går straks videre til den næste.",
        ],
      },
      fi: {
        title: "Tilaa säästävä Drive ja turvallisemmat päivitykset",
        summary: "Muiden tietokoneidesi tiedostot pysyvät pilvessä, kunnes avaat ne, ja jokainen päivitys tarkistetaan ennen käyttöönottoa.",
        highlights: [
          { title: "Drive pitää tilaa vapaana", text: "Muiden tietokoneidesi suuret tiedostot pysyvät nyt pilvessä, kunnes sinä tai Stella avaatte ne, ja latautuvat sitten itsestään. Valitse ”Pidä tällä tietokoneella” sille, minkä haluat aina täällä, tai ”Tallenna nimellä…” tehdäksesi kopion." },
          { title: "Päivitykset, jotka tarkistavat itsensä", text: "Päivitykset, Stellan itseensä tekemät muutokset ja muilta tietokoneiltasi tulevat muutokset otetaan nyt käyttöön vasta, kun Stella on tarkistanut niiden käynnistyvän. Jos versio ei silti käynnisty, Stella palaa itsestään viimeisimpään toimineeseen." },
        ],
        more: [
          "Stella löytää asioita aiemmista keskusteluista paremmin, myös sanan osasta, kirjoitusvirheestä tai vain samalta kuulostavasta sanasta.",
          "Järjestelmän ikkunapainikkeet eivät enää ilmesty uudelleen Stellan pääikkunaan.",
          "Windowsissa Stella ei enää kuormita suoritinta sen jälkeen, kun sen ikkuna on ollut taustalla.",
          "Musiikki tekee yhden kappaleen jokaisesta Aloita-painalluksesta, ja ohitus siirtyy heti seuraavaan.",
        ],
      },
      cs: {
        title: "Drive, který šetří místo, a bezpečnější aktualizace",
        summary: "Soubory z vašich dalších počítačů zůstávají v cloudu, dokud je neotevřete, a každá aktualizace se před použitím ověří.",
        highlights: [
          { title: "Drive nechává místo volné", text: "Velké soubory z vašich dalších počítačů teď zůstávají v cloudu, dokud je vy nebo Stella neotevřete, a pak se samy stáhnou. Zvolte „Ponechat v tomto počítači“ pro to, co tu chcete mít vždy, nebo „Uložit jako…“ pro kopii." },
          { title: "Aktualizace, které se samy ověří", text: "Aktualizace, změny, které Stella dělá sama sobě, i změny z vašich dalších počítačů se teď použijí až poté, co Stella ověří, že se spustí. Pokud se verze přesto nespustí, Stella se sama vrátí k poslední, která fungovala." },
        ],
        more: [
          "Stella lépe najde věci z dřívějších konverzací, i podle části slova, s překlepem nebo podle slova, které jen podobně zní.",
          "Systémová tlačítka okna se už v hlavním okně Stelly znovu neobjevují.",
          "Ve Windows už Stella nezatěžuje procesor poté, co její okno zůstalo na pozadí.",
          "Hudba vytvoří jednu skladbu na každé stisknutí Spustit a přeskočení hned přejde na další.",
        ],
      },
      el: {
        title: "Ένα Drive που εξοικονομεί χώρο και πιο ασφαλείς ενημερώσεις",
        summary: "Τα αρχεία από τους άλλους υπολογιστές σας μένουν στο cloud μέχρι να τα ανοίξετε, και κάθε ενημέρωση ελέγχεται πριν εφαρμοστεί.",
        highlights: [
          { title: "Το Drive αφήνει ελεύθερο χώρο", text: "Τα μεγάλα αρχεία από τους άλλους υπολογιστές σας μένουν πλέον στο cloud μέχρι εσείς ή η Stella να τα ανοίξετε, και τότε κατεβαίνουν μόνα τους. Επιλέξτε «Διατήρηση σε αυτόν τον υπολογιστή» για ό,τι θέλετε πάντα εδώ ή «Αποθήκευση ως…» για αντίγραφο." },
          { title: "Ενημερώσεις που ελέγχουν τον εαυτό τους", text: "Οι ενημερώσεις, οι αλλαγές που κάνει η Stella στον εαυτό της και οι αλλαγές από τους άλλους υπολογιστές σας εφαρμόζονται πλέον μόνο αφού η Stella ελέγξει ότι ξεκινούν. Αν μια έκδοση και πάλι δεν ξεκινά, η Stella επιστρέφει μόνη της στην τελευταία που λειτουργούσε." },
        ],
        more: [
          "Η Stella βρίσκει καλύτερα πράγματα από παλαιότερες συζητήσεις, ακόμη και από μέρος μιας λέξης, ένα ορθογραφικό λάθος ή μια λέξη που απλώς ακούγεται ίδια.",
          "Τα κουμπιά παραθύρου του συστήματος δεν εμφανίζονται πλέον ξανά στο κύριο παράθυρο της Stella.",
          "Στα Windows, η Stella δεν απασχολεί πλέον τον επεξεργαστή αφού το παράθυρό της έμεινε στο παρασκήνιο.",
          "Η Μουσική φτιάχνει ένα τραγούδι σε κάθε Έναρξη, και η παράλειψη περνά αμέσως στο επόμενο.",
        ],
      },
      tr: {
        title: "Yer kazandıran Drive ve daha güvenli güncellemeler",
        summary: "Diğer bilgisayarlarınızdaki dosyalar siz açana kadar bulutta kalır ve her güncelleme uygulanmadan önce kontrol edilir.",
        highlights: [
          { title: "Drive yer açık tutar", text: "Diğer bilgisayarlarınızdaki büyük dosyalar artık siz ya da Stella açana kadar bulutta kalıyor, açılınca kendiliğinden iniyor. Burada hep olmasını istediğiniz şeyler için \"Bu bilgisayarda tut\"u, kopya almak için \"Farklı kaydet…\"i seçin." },
          { title: "Kendini kontrol eden güncellemeler", text: "Güncellemeler, Stella'nın kendinde yaptığı değişiklikler ve diğer bilgisayarlarından gelen değişiklikler artık ancak Stella başladıklarını kontrol ettikten sonra uygulanıyor. Bir sürüm yine de başlamazsa Stella, çalışan son sürüme kendiliğinden geri döner." },
        ],
        more: [
          "Stella önceki sohbetlerdeki şeyleri artık daha iyi buluyor; bir kelimenin bir kısmından, bir yazım hatasından ya da yalnızca benzer okunan bir kelimeden bile.",
          "Sistemin pencere düğmeleri artık Stella'nın ana penceresinde yeniden görünmüyor.",
          "Windows'ta Stella, penceresi arka planda kaldıktan sonra artık işlemciyi meşgul etmiyor.",
          "Müzik her Başlat'ta bir şarkı yapar ve atlama hemen sonrakine geçer.",
        ],
      },
      ro: {
        title: "Un Drive care economisește spațiu și actualizări mai sigure",
        summary: "Fișierele de pe celelalte computere ale tale rămân în cloud până le deschizi, iar fiecare actualizare este verificată înainte de a fi aplicată.",
        highlights: [
          { title: "Drive lasă spațiu liber", text: "Fișierele mari de pe celelalte computere ale tale rămân acum în cloud până când tu sau Stella le deschideți, apoi se descarcă singure. Alege „Păstrează pe acest computer” pentru ce vrei să ai mereu aici sau „Salvează ca…” pentru o copie." },
          { title: "Actualizări care se verifică singure", text: "Actualizările, modificările pe care Stella și le face singură și cele venite de pe celelalte computere ale tale se aplică acum doar după ce Stella a verificat că pornesc. Dacă totuși o versiune nu pornește, Stella revine singură la ultima care a funcționat." },
        ],
        more: [
          "Stella găsește mai bine lucruri din conversațiile anterioare, chiar și după o parte dintr-un cuvânt, o greșeală de scriere sau un cuvânt care doar sună la fel.",
          "Butoanele de fereastră ale sistemului nu mai reapar în fereastra principală a Stellei.",
          "Pe Windows, Stella nu mai ține procesorul ocupat după ce fereastra ei a stat în fundal.",
          "Muzica face o melodie la fiecare Start, iar sărirea trece imediat la următoarea.",
        ],
      },
      hu: {
        title: "Helyet spóroló Drive és biztonságosabb frissítések",
        summary: "A többi számítógépedről származó fájlok a felhőben maradnak, amíg meg nem nyitod őket, és minden frissítést ellenőriz a Stella, mielőtt életbe lép.",
        highlights: [
          { title: "A Drive helyet hagy", text: "A többi számítógépedről származó nagy fájlok most a felhőben maradnak, amíg te vagy a Stella meg nem nyitja őket, aztán maguktól letöltődnek. Válaszd a „Megtartás ezen a számítógépen” lehetőséget, amit mindig itt szeretnél, vagy a „Mentés másként…” lehetőséget egy másolathoz." },
          { title: "Önmagukat ellenőrző frissítések", text: "A frissítések, a Stella saját magán végzett módosításai és a többi számítógépedről érkező módosítások most csak akkor lépnek életbe, ha a Stella ellenőrizte, hogy elindulnak. Ha egy verzió mégsem indul el, a Stella magától visszatér az utolsó működőhöz." },
        ],
        more: [
          "A Stella jobban megtalálja a korábbi beszélgetésekben elhangzottakat, akár szórészletből, elírásból vagy csak hasonlóan hangzó szóból is.",
          "A rendszer ablakgombjai többé nem jelennek meg újra a Stella főablakában.",
          "Windowson a Stella már nem terheli a processzort, miután az ablaka a háttérben volt.",
          "A Zene minden Indításra egy dalt készít, a kihagyás pedig azonnal a következőre lép.",
        ],
      },
      ar: {
        title: "Drive يوفّر المساحة وتحديثات أكثر أمانًا",
        summary: "تبقى الملفات القادمة من أجهزتك الأخرى في السحابة حتى تفتحها، ويُفحص كل تحديث قبل تطبيقه.",
        highlights: [
          { title: "Drive يترك مساحة فارغة", text: "صارت الملفات الكبيرة القادمة من أجهزتك الأخرى تبقى في السحابة حتى تفتحها أنت أو Stella، ثم تُنزَّل تلقائيًا. اختر «الاحتفاظ على هذا الكمبيوتر» لما تريده هنا دائمًا، أو «حفظ باسم…» لعمل نسخة." },
          { title: "تحديثات تفحص نفسها", text: "لم تعد التحديثات والتغييرات التي تجريها Stella على نفسها والتغييرات القادمة من أجهزتك الأخرى تُطبَّق إلا بعد أن تتحقق Stella من أنها تعمل. وإذا لم يعمل إصدار رغم ذلك، تعود Stella تلقائيًا إلى آخر إصدار كان يعمل." },
        ],
        more: [
          "تعثر Stella على ما ورد في محادثاتك السابقة بشكل أفضل، حتى من جزء من كلمة أو خطأ إملائي أو كلمة تشبهها في النطق فقط.",
          "لم تعد أزرار النافذة الخاصة بالنظام تظهر مجددًا في نافذة Stella الرئيسية.",
          "على Windows، لم تعد Stella تُبقي المعالج مشغولًا بعد ترك نافذتها في الخلفية.",
          "تصنع الموسيقى أغنية واحدة مع كل ضغطة على «ابدأ»، والتخطي ينتقل إلى التالية فورًا.",
        ],
      },
      hi: {
        title: "जगह बचाने वाला Drive और ज़्यादा सुरक्षित अपडेट",
        summary: "आपके दूसरे कंप्यूटरों की फ़ाइलें तब तक क्लाउड में रहती हैं जब तक आप उन्हें खोलें नहीं, और हर अपडेट लागू होने से पहले जाँचा जाता है।",
        highlights: [
          { title: "Drive जगह खाली रखता है", text: "आपके दूसरे कंप्यूटरों की बड़ी फ़ाइलें अब तब तक क्लाउड में रहती हैं जब तक आप या Stella उन्हें न खोलें, फिर वे अपने-आप डाउनलोड हो जाती हैं। जो चीज़ हमेशा यहीं चाहिए उसके लिए «इस कंप्यूटर पर रखें» चुनें, या कॉपी बनाने के लिए «इस रूप में सहेजें…»।" },
          { title: "ख़ुद को जाँचने वाले अपडेट", text: "अपडेट, Stella के ख़ुद में किए गए बदलाव और आपके दूसरे कंप्यूटरों से आए बदलाव अब तभी लागू होते हैं जब Stella जाँच ले कि वे शुरू होते हैं। अगर फिर भी कोई वर्शन शुरू न हो, तो Stella अपने-आप पिछले चलने वाले वर्शन पर लौट आती है।" },
        ],
        more: [
          "Stella अब पिछली बातचीत से चीज़ें बेहतर ढूँढती है, चाहे शब्द का एक हिस्सा हो, कोई टाइपो हो या सिर्फ़ मिलती-जुलती आवाज़ वाला शब्द।",
          "सिस्टम के विंडो बटन अब Stella की मुख्य विंडो पर दोबारा नहीं दिखते।",
          "Windows पर, विंडो बैकग्राउंड में छोड़ने के बाद Stella अब प्रोसेसर को व्यस्त नहीं रखती।",
          "Music हर Start पर एक गाना बनाता है, और स्किप तुरंत अगले पर चला जाता है।",
        ],
      },
      id: {
        title: "Drive yang menghemat ruang, dan pembaruan yang lebih aman",
        summary: "File dari komputer Anda yang lain tetap di cloud sampai Anda membukanya, dan setiap pembaruan diperiksa sebelum diterapkan.",
        highlights: [
          { title: "Drive menjaga ruang tetap lega", text: "File besar dari komputer Anda yang lain kini tetap di cloud sampai Anda atau Stella membukanya, lalu terunduh dengan sendirinya. Pilih \"Simpan di komputer ini\" untuk yang ingin selalu ada di sini, atau \"Simpan sebagai…\" untuk membuat salinan." },
          { title: "Pembaruan yang memeriksa dirinya sendiri", text: "Pembaruan, perubahan yang Stella buat pada dirinya sendiri, dan perubahan dari komputer Anda yang lain kini baru diterapkan setelah Stella memastikan semuanya bisa berjalan. Jika sebuah versi tetap tidak bisa berjalan, Stella kembali sendiri ke versi terakhir yang berfungsi." },
        ],
        more: [
          "Stella kini lebih mudah menemukan isi percakapan sebelumnya, bahkan dari sebagian kata, salah ketik, atau kata yang hanya terdengar mirip.",
          "Tombol jendela sistem tidak lagi muncul kembali di jendela utama Stella.",
          "Di Windows, Stella tidak lagi membuat prosesor sibuk setelah jendelanya dibiarkan di latar belakang.",
          "Musik membuat satu lagu setiap kali Mulai ditekan, dan lewati langsung pindah ke lagu berikutnya.",
        ],
      },
      vi: {
        title: "Drive tiết kiệm dung lượng và cập nhật an toàn hơn",
        summary: "Tệp từ các máy tính khác của bạn ở lại trên đám mây cho đến khi bạn mở, và mọi bản cập nhật đều được kiểm tra trước khi áp dụng.",
        highlights: [
          { title: "Drive giữ dung lượng trống", text: "Tệp lớn từ các máy tính khác của bạn giờ ở lại trên đám mây cho đến khi bạn hoặc Stella mở, rồi tự tải xuống. Chọn \"Giữ trên máy tính này\" cho những gì bạn muốn luôn có ở đây, hoặc \"Lưu thành…\" để tạo bản sao." },
          { title: "Bản cập nhật tự kiểm tra", text: "Các bản cập nhật, những thay đổi Stella tự thực hiện và thay đổi từ các máy tính khác của bạn giờ chỉ được áp dụng sau khi Stella kiểm tra rằng chúng khởi động được. Nếu một phiên bản vẫn không khởi động, Stella sẽ tự quay về phiên bản gần nhất đã chạy tốt." },
        ],
        more: [
          "Stella tìm lại nội dung trong các cuộc trò chuyện trước tốt hơn, kể cả khi chỉ có một phần của từ, gõ sai chính tả hoặc một từ chỉ nghe giống.",
          "Các nút cửa sổ của hệ thống không còn xuất hiện lại trên cửa sổ chính của Stella.",
          "Trên Windows, Stella không còn khiến bộ xử lý bận rộn sau khi cửa sổ của cô ấy bị để ở chế độ nền.",
          "Âm nhạc tạo một bài mỗi lần bấm Bắt đầu, và bỏ qua chuyển ngay sang bài tiếp theo.",
        ],
      },
      th: {
        title: "Drive ที่ช่วยประหยัดพื้นที่ และอัปเดตที่ปลอดภัยขึ้น",
        summary: "ไฟล์จากคอมพิวเตอร์เครื่องอื่นของคุณจะอยู่บนคลาวด์จนกว่าคุณจะเปิด และทุกการอัปเดตจะถูกตรวจก่อนนำไปใช้",
        highlights: [
          { title: "Drive เว้นพื้นที่ว่างไว้ให้", text: "ไฟล์ขนาดใหญ่จากคอมพิวเตอร์เครื่องอื่นของคุณจะอยู่บนคลาวด์จนกว่าคุณหรือ Stella จะเปิด แล้วจึงดาวน์โหลดเอง เลือก \"เก็บไว้ในคอมพิวเตอร์เครื่องนี้\" สำหรับสิ่งที่อยากให้อยู่ที่นี่เสมอ หรือ \"บันทึกเป็น…\" เพื่อทำสำเนา" },
          { title: "อัปเดตที่ตรวจตัวเองได้", text: "อัปเดต การเปลี่ยนแปลงที่ Stella ทำกับตัวเอง และการเปลี่ยนแปลงจากคอมพิวเตอร์เครื่องอื่นของคุณ จะถูกนำไปใช้ก็ต่อเมื่อ Stella ตรวจแล้วว่าเปิดขึ้น หากเวอร์ชันใดยังเปิดไม่ขึ้น Stella จะกลับไปใช้เวอร์ชันล่าสุดที่ทำงานได้เอง" },
        ],
        more: [
          "Stella หาสิ่งที่เคยคุยกันในบทสนทนาก่อนหน้าได้ดีขึ้น แม้จากคำเพียงบางส่วน คำที่พิมพ์ผิด หรือคำที่แค่ออกเสียงคล้ายกัน",
          "ปุ่มหน้าต่างของระบบจะไม่กลับมาแสดงบนหน้าต่างหลักของ Stella อีก",
          "บน Windows Stella จะไม่ทำให้โปรเซสเซอร์ทำงานหนักอีกหลังจากหน้าต่างถูกทิ้งไว้เบื้องหลัง",
          "เพลงจะสร้างหนึ่งเพลงต่อการกดเริ่มหนึ่งครั้ง และการข้ามจะไปเพลงถัดไปทันที",
        ],
      },
      he: {
        title: "Drive שחוסך מקום ועדכונים בטוחים יותר",
        summary: "קבצים מהמחשבים האחרים שלך נשארים בענן עד שתפתח אותם, וכל עדכון נבדק לפני שהוא נכנס.",
        highlights: [
          { title: "Drive משאיר מקום פנוי", text: "קבצים גדולים מהמחשבים האחרים שלך נשארים עכשיו בענן עד שאתה או Stella פותחים אותם, ואז יורדים מעצמם. בחר \"שמור במחשב הזה\" למה שתרצה כאן תמיד, או \"שמור בשם…\" כדי ליצור עותק." },
          { title: "עדכונים שבודקים את עצמם", text: "עדכונים, שינויים ש-Stella עושה בעצמה ושינויים מהמחשבים האחרים שלך נכנסים עכשיו רק אחרי ש-Stella בדקה שהם עולים. אם גרסה בכל זאת לא עולה, Stella חוזרת מעצמה לאחרונה שעבדה." },
        ],
        more: [
          "Stella מוצאת טוב יותר דברים משיחות קודמות, גם מחלק ממילה, משגיאת הקלדה או ממילה שרק נשמעת דומה.",
          "כפתורי החלון של המערכת כבר לא מופיעים שוב בחלון הראשי של Stella.",
          "ב-Windows, Stella כבר לא מעסיקה את המעבד אחרי שהחלון שלה נשאר ברקע.",
          "מוזיקה יוצרת שיר אחד בכל לחיצה על התחל, ודילוג עובר מיד לשיר הבא.",
        ],
      },
    },
  },
  {
    date: "2026-12-10",
    release: 102,
    at: "2026-12-10T05:51:12.122Z",
    title: "Always-on Stella, and pages that scroll right",
    summary: "With a top AI plan connected, Stella can follow up on open loops by herself, pages she draws scroll the right way, and Views get a fresh modern look.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Always-on Stella", text: "With Claude Max, a paid ChatGPT plan or Google AI Ultra connected, you can turn on Always-on in Settings › Privacy. Stella then follows up on open loops by herself and looks over your week, more often when a lot is going on, and keeps what she finds for when you're back. She never sends, spends or books without you." },
      { title: "Pages scroll the way you expect", text: "Views and pages Stella draws now scroll in the right direction, keep up with your trackpad or mouse wheel, and keep pinned headers in place." },
      { title: "A fresh look for Views", text: "Views Stella makes now share a clean, modern style: new type, light and dark surfaces, cards and calm colours." },
    ],
    more: [
      "Stella no longer says you're signed out of Gemini when your computer is just busy.",
      "Notices above the message box, like signing in to Claude, now sit on a solid card that's easy to read.",
      "Long chats keep more of their context when Stella's tools change mid-conversation, so replies come faster and use less of your plan.",
    ],
    translations: {
      es: {
        title: "Stella siempre activa y páginas que se desplazan bien",
        summary: "Con un plan de IA superior conectado, Stella puede dar seguimiento por su cuenta a lo pendiente, las páginas que dibuja se desplazan en el sentido correcto y las vistas estrenan un aspecto moderno.",
        highlights: [
          { title: "Always-on Stella", text: "Con Claude Max, un plan de pago de ChatGPT o Google AI Ultra conectado, puedes activar Always-on Stella en Ajustes › Privacidad. Stella dará seguimiento por su cuenta a lo pendiente y repasará tu semana, más a menudo cuando hay mucho en marcha, y guardará lo que encuentre para cuando vuelvas. Nunca envía, gasta ni reserva nada sin ti." },
          { title: "Las páginas se desplazan como esperas", text: "Las vistas y páginas que dibuja Stella ahora se desplazan en el sentido correcto, siguen el ritmo de tu trackpad o rueda del ratón y mantienen fijos los encabezados que deben quedarse en su sitio." },
          { title: "Un aspecto nuevo para las vistas", text: "Las vistas que crea Stella comparten ahora un estilo limpio y moderno: nueva tipografía, superficies claras y oscuras, tarjetas y colores tranquilos." },
        ],
        more: [
          "Stella ya no dice que cerraste sesión en Gemini cuando tu ordenador solo está ocupado.",
          "Los avisos sobre el cuadro de mensaje, como iniciar sesión en Claude, aparecen ahora en una tarjeta sólida y fácil de leer.",
          "Las conversaciones largas conservan más contexto cuando cambian las herramientas de Stella a mitad de conversación, así que las respuestas llegan antes y gastan menos de tu plan.",
        ],
      },
      fr: {
        title: "Stella toujours active, et des pages qui défilent bien",
        summary: "Avec un forfait d'IA haut de gamme connecté, Stella peut relancer d'elle-même ce qui reste en suspens, les pages qu'elle dessine défilent dans le bon sens et les vues adoptent un style moderne.",
        highlights: [
          { title: "Always-on Stella", text: "Avec Claude Max, un forfait ChatGPT payant ou Google AI Ultra connecté, vous pouvez activer « Always-on Stella » dans Réglages › Confidentialité. Stella relance alors d'elle-même ce qui reste en suspens et passe votre semaine en revue, plus souvent quand il se passe beaucoup de choses, et garde ce qu'elle trouve pour votre retour. Elle n'envoie, ne dépense et ne réserve jamais rien sans vous." },
          { title: "Des pages qui défilent comme prévu", text: "Les vues et pages que dessine Stella défilent désormais dans le bon sens, suivent votre trackpad ou votre molette sans retard et gardent en place les en-têtes épinglés." },
          { title: "Un nouveau style pour les vues", text: "Les vues que crée Stella partagent désormais un style net et moderne : nouvelle typographie, surfaces claires et sombres, cartes et couleurs apaisées." },
        ],
        more: [
          "Stella n'indique plus que vous êtes déconnecté de Gemini quand votre ordinateur est simplement occupé.",
          "Les avis au-dessus de la zone de message, comme la connexion à Claude, s'affichent maintenant sur une carte pleine, facile à lire.",
          "Les longues conversations gardent plus de contexte quand les outils de Stella changent en cours de route : les réponses arrivent plus vite et consomment moins de votre forfait.",
        ],
      },
      de: {
        title: "Stella immer aktiv, und Seiten, die richtig scrollen",
        summary: "Mit einem Top-KI-Abo verbunden kann Stella offene Punkte selbst nachverfolgen, ihre Seiten scrollen in die richtige Richtung, und Ansichten bekommen einen frischen, modernen Look.",
        highlights: [
          { title: "Always-on Stella", text: "Mit Claude Max, einem bezahlten ChatGPT-Abo oder Google AI Ultra verbunden kannst du „Always-on Stella“ unter Einstellungen › Datenschutz einschalten. Stella verfolgt dann offene Punkte selbst nach und schaut über deine Woche, öfter, wenn viel los ist, und hebt auf, was sie findet, bis du zurück bist. Sie sendet, bezahlt oder bucht nie etwas ohne dich." },
          { title: "Seiten scrollen, wie du es erwartest", text: "Ansichten und Seiten, die Stella zeichnet, scrollen jetzt in die richtige Richtung, folgen Trackpad und Mausrad ohne Verzögerung und halten fixierte Überschriften an ihrem Platz." },
          { title: "Ein frischer Look für Ansichten", text: "Ansichten, die Stella erstellt, teilen jetzt einen klaren, modernen Stil: neue Schrift, helle und dunkle Flächen, Karten und ruhige Farben." },
        ],
        more: [
          "Stella meldet nicht mehr, dass du bei Gemini abgemeldet bist, wenn dein Computer nur ausgelastet ist.",
          "Hinweise über dem Nachrichtenfeld, etwa die Anmeldung bei Claude, stehen jetzt auf einer festen, gut lesbaren Karte.",
          "Lange Chats behalten mehr Kontext, wenn sich Stellas Werkzeuge mitten im Gespräch ändern, sodass Antworten schneller kommen und weniger von deinem Abo verbrauchen.",
        ],
      },
      it: {
        title: "Stella sempre attiva e pagine che scorrono bene",
        summary: "Con un piano IA di fascia alta collegato, Stella può seguire da sola le cose in sospeso, le pagine che disegna scorrono nel verso giusto e le viste hanno un nuovo aspetto moderno.",
        highlights: [
          { title: "Always-on Stella", text: "Con Claude Max, un piano ChatGPT a pagamento o Google AI Ultra collegato, puoi attivare Always-on Stella in Impostazioni › Privacy. Stella segue da sola le cose in sospeso e dà un'occhiata alla tua settimana, più spesso quando c'è molto in corso, e tiene da parte ciò che trova per quando torni. Non invia, non spende e non prenota mai nulla senza di te." },
          { title: "Le pagine scorrono come ti aspetti", text: "Le viste e le pagine disegnate da Stella ora scorrono nel verso giusto, seguono trackpad e rotella senza ritardi e tengono al loro posto le intestazioni fissate." },
          { title: "Un nuovo aspetto per le viste", text: "Le viste create da Stella ora condividono uno stile pulito e moderno: nuovi caratteri, superfici chiare e scure, schede e colori tranquilli." },
        ],
        more: [
          "Stella non dice più che sei uscito da Gemini quando il computer è solo occupato.",
          "Gli avvisi sopra la casella dei messaggi, come l'accesso a Claude, ora compaiono su una scheda piena e facile da leggere.",
          "Le chat lunghe conservano più contesto quando gli strumenti di Stella cambiano a metà conversazione, così le risposte arrivano prima e consumano meno del tuo piano.",
        ],
      },
      pt: {
        title: "Stella sempre ativa e páginas que deslizam bem",
        summary: "Com um plano de IA de topo ligado, a Stella pode acompanhar sozinha o que ficou pendente, as páginas que desenha deslizam no sentido certo e as vistas ganham um visual moderno.",
        highlights: [
          { title: "Always-on Stella", text: "Com o Claude Max, um plano pago do ChatGPT ou o Google AI Ultra ligado, podes ativar Always-on Stella em Definições › Privacidade. A Stella acompanha sozinha o que ficou pendente e revê a tua semana, mais vezes quando há muito a acontecer, e guarda o que encontra para quando voltares. Nunca envia, gasta ou reserva nada sem ti." },
          { title: "As páginas deslizam como esperas", text: "As vistas e páginas que a Stella desenha deslizam agora no sentido certo, acompanham o trackpad ou a roda do rato sem atraso e mantêm fixos os cabeçalhos que devem ficar no lugar." },
          { title: "Um visual novo para as vistas", text: "As vistas que a Stella cria partilham agora um estilo limpo e moderno: nova tipografia, superfícies claras e escuras, cartões e cores calmas." },
        ],
        more: [
          "A Stella já não diz que terminaste sessão no Gemini quando o computador está apenas ocupado.",
          "Os avisos acima da caixa de mensagem, como iniciar sessão no Claude, aparecem agora num cartão sólido e fácil de ler.",
          "As conversas longas guardam mais contexto quando as ferramentas da Stella mudam a meio, por isso as respostas chegam mais depressa e gastam menos do teu plano.",
        ],
      },
      nl: {
        title: "Altijd-aan Stella, en pagina's die goed scrollen",
        summary: "Met een top-AI-abonnement gekoppeld kan Stella zelf openstaande zaken opvolgen, scrollen haar pagina's de goede kant op en krijgen weergaven een frisse, moderne look.",
        highlights: [
          { title: "Always-on Stella", text: "Met Claude Max, een betaald ChatGPT-abonnement of Google AI Ultra gekoppeld zet je Always-on Stella aan via Instellingen › Privacy. Stella volgt dan zelf openstaande zaken op en kijkt naar je week, vaker als er veel speelt, en bewaart wat ze vindt voor als je terug bent. Ze verstuurt, betaalt of boekt nooit iets zonder jou." },
          { title: "Pagina's scrollen zoals je verwacht", text: "Weergaven en pagina's die Stella tekent, scrollen nu de goede kant op, houden je trackpad of muiswiel bij en laten vastgezette koppen op hun plek." },
          { title: "Een frisse look voor weergaven", text: "Weergaven die Stella maakt, delen nu een strakke, moderne stijl: nieuwe letters, lichte en donkere vlakken, kaarten en rustige kleuren." },
        ],
        more: [
          "Stella zegt niet meer dat je bent uitgelogd bij Gemini als je computer gewoon druk is.",
          "Meldingen boven het berichtvak, zoals inloggen bij Claude, staan nu op een dichte kaart die goed leesbaar is.",
          "Lange chats houden meer context vast als Stella's tools halverwege veranderen, zodat antwoorden sneller komen en minder van je abonnement gebruiken.",
        ],
      },
      ru: {
        title: "Stella всегда на связи и страницы, которые прокручиваются правильно",
        summary: "С подключённым топовым тарифом ИИ Stella может сама доводить незакрытые дела, её страницы прокручиваются в нужную сторону, а представления получили свежий современный вид.",
        highlights: [
          { title: "Always-on Stella", text: "Если подключены Claude Max, платный тариф ChatGPT или Google AI Ultra, включите «Always-on Stella» в Настройках › Конфиденциальность. Stella сама будет доводить незакрытые дела и просматривать вашу неделю — чаще, когда дел много, — и сохранит находки к вашему возвращению. Она никогда ничего не отправляет, не тратит и не бронирует без вас." },
          { title: "Страницы прокручиваются как надо", text: "Представления и страницы, которые рисует Stella, теперь прокручиваются в правильную сторону, без задержки следуют за трекпадом или колесом мыши и держат закреплённые заголовки на месте." },
          { title: "Новый вид представлений", text: "Представления, которые создаёт Stella, теперь в едином чистом современном стиле: новый шрифт, светлые и тёмные поверхности, карточки и спокойные цвета." },
        ],
        more: [
          "Stella больше не сообщает, что вы вышли из Gemini, когда компьютер просто занят.",
          "Уведомления над полем сообщения, например о входе в Claude, теперь на плотной карточке, которую легко читать.",
          "Длинные чаты сохраняют больше контекста, когда инструменты Stella меняются посреди разговора, поэтому ответы приходят быстрее и расходуют меньше вашего тарифа.",
        ],
      },
      ja: {
        title: "常にオンの Stella と、正しくスクロールするページ",
        summary: "上位の AI プランを接続すると、Stella が未完了のことを自分でフォローアップします。描くページは正しい方向にスクロールし、ビューは新しいモダンな見た目になりました。",
        highlights: [
          { title: "Always-on Stella", text: "Claude Max、ChatGPT の有料プラン、または Google AI Ultra を接続していれば、設定 › プライバシーで「Always-on Stella」をオンにできます。Stella は未完了のことを自分でフォローアップし、あなたの一週間を見渡します。忙しいときはより頻繁に行い、見つけたことはあなたが戻るまで取っておきます。あなたの同意なしに送信、支払い、予約をすることはありません。" },
          { title: "ページが思いどおりにスクロール", text: "Stella が描くビューやページが正しい方向にスクロールし、トラックパッドやマウスホイールに遅れずついていき、固定された見出しもその場にとどまるようになりました。" },
          { title: "ビューの新しい見た目", text: "Stella が作るビューは、すっきりしたモダンなスタイルに統一されました。新しい書体、明るい面と暗い面、カード、落ち着いた色です。" },
        ],
        more: [
          "コンピューターが混み合っているだけのときに、Gemini からサインアウトしたと表示されることはなくなりました。",
          "Claude へのサインインなど、メッセージ欄の上の通知が読みやすい不透明なカードで表示されるようになりました。",
          "会話の途中で Stella のツールが変わっても、長いチャットがより多くの文脈を保つため、返信が速くなり、プランの使用量も減ります。",
        ],
      },
      "zh-Hans": {
        title: "始终在线的 Stella，以及滚动正确的页面",
        summary: "连接顶级 AI 套餐后，Stella 可以主动跟进未完成的事；她绘制的页面滚动方向正确，视图也换上了全新的现代外观。",
        highlights: [
          { title: "Always-on Stella", text: "连接 Claude Max、ChatGPT 付费套餐或 Google AI Ultra 后，你可以在“设置 › 隐私”中开启“Always-on Stella”。Stella 会主动跟进未完成的事并回顾你的一周，事情多时会更频繁，并把发现留到你回来时再告诉你。没有你的同意，她绝不会发送、花钱或预订。" },
          { title: "页面按你期望的方式滚动", text: "Stella 绘制的视图和页面现在会朝正确方向滚动，紧跟触控板或鼠标滚轮，固定的标题也会保持在原位。" },
          { title: "视图的全新外观", text: "Stella 制作的视图现在统一采用简洁现代的风格：新字体、浅色和深色表面、卡片以及柔和的配色。" },
        ],
        more: [
          "电脑只是繁忙时，Stella 不再误报你已退出 Gemini。",
          "消息框上方的提示（例如登录 Claude）现在显示在不透明的卡片上，更易阅读。",
          "对话中途 Stella 的工具发生变化时，长对话能保留更多上下文，回复更快，也更省你的套餐额度。",
        ],
      },
      "zh-Hant": {
        title: "始終在線的 Stella，以及捲動正確的頁面",
        summary: "連結頂級 AI 方案後，Stella 可以主動跟進未完成的事；她繪製的頁面捲動方向正確，檢視也換上了全新的現代外觀。",
        highlights: [
          { title: "Always-on Stella", text: "連結 Claude Max、ChatGPT 付費方案或 Google AI Ultra 後，你可以在「設定 › 隱私」中開啟「Always-on Stella」。Stella 會主動跟進未完成的事並回顧你的一週，事情多時會更頻繁，並把發現留到你回來時再告訴你。沒有你的同意，她絕不會傳送、花錢或預訂。" },
          { title: "頁面依你預期的方式捲動", text: "Stella 繪製的檢視和頁面現在會朝正確方向捲動，緊跟觸控板或滑鼠滾輪，固定的標題也會留在原位。" },
          { title: "檢視的全新外觀", text: "Stella 製作的檢視現在統一採用簡潔現代的風格：新字體、淺色與深色表面、卡片以及柔和的配色。" },
        ],
        more: [
          "電腦只是忙碌時，Stella 不再誤報你已登出 Gemini。",
          "訊息框上方的提示（例如登入 Claude）現在顯示在不透明的卡片上，更容易閱讀。",
          "對話中途 Stella 的工具改變時，長對話能保留更多上下文，回覆更快，也更省你的方案額度。",
        ],
      },
      ko: {
        title: "항상 켜진 Stella, 그리고 제대로 스크롤되는 페이지",
        summary: "최상위 AI 요금제를 연결하면 Stella가 미완료된 일을 스스로 챙기고, 그리는 페이지는 올바른 방향으로 스크롤되며, 뷰는 새롭고 현대적인 모습이 됩니다.",
        highlights: [
          { title: "Always-on Stella", text: "Claude Max, 유료 ChatGPT 요금제 또는 Google AI Ultra를 연결했다면 설정 › 개인정보에서 'Always-on Stella'를 켤 수 있습니다. Stella가 미완료된 일을 스스로 챙기고 한 주를 살펴보며, 일이 많을 때는 더 자주 확인하고 찾은 내용은 돌아오실 때까지 보관합니다. 사용자 없이 보내거나 결제하거나 예약하는 일은 절대 없습니다." },
          { title: "예상대로 스크롤되는 페이지", text: "Stella가 그리는 뷰와 페이지가 이제 올바른 방향으로 스크롤되고, 트랙패드나 마우스 휠을 지연 없이 따라가며, 고정된 머리글도 제자리에 머뭅니다." },
          { title: "뷰의 새로운 모습", text: "Stella가 만드는 뷰가 이제 깔끔하고 현대적인 스타일을 함께 씁니다. 새 서체, 밝고 어두운 표면, 카드, 차분한 색상입니다." },
        ],
        more: [
          "컴퓨터가 바쁠 뿐인데 Gemini에서 로그아웃되었다고 알리는 일이 더 이상 없습니다.",
          "Claude 로그인 같은 메시지 입력란 위의 알림이 이제 읽기 쉬운 불투명 카드에 표시됩니다.",
          "대화 도중 Stella의 도구가 바뀌어도 긴 채팅이 더 많은 맥락을 유지해, 답변이 더 빨라지고 요금제 사용량도 줄어듭니다.",
        ],
      },
      pl: {
        title: "Stella zawsze w gotowości i strony, które przewijają się poprawnie",
        summary: "Z podłączonym najwyższym planem AI Stella może sama doglądać otwartych spraw, rysowane przez nią strony przewijają się we właściwą stronę, a widoki mają świeży, nowoczesny wygląd.",
        highlights: [
          { title: "Always-on Stella", text: "Mając podłączony Claude Max, płatny plan ChatGPT lub Google AI Ultra, możesz włączyć Always-on Stella w Ustawienia › Prywatność. Stella sama dogląda otwartych spraw i przegląda Twój tydzień, częściej, gdy dużo się dzieje, a to, co znajdzie, zachowuje na Twój powrót. Nigdy niczego nie wysyła, nie płaci ani nie rezerwuje bez Ciebie." },
          { title: "Strony przewijają się tak, jak oczekujesz", text: "Widoki i strony rysowane przez Stellę przewijają się teraz we właściwą stronę, nadążają za gładzikiem lub kółkiem myszy i trzymają przypięte nagłówki na miejscu." },
          { title: "Nowy wygląd widoków", text: "Widoki tworzone przez Stellę mają teraz wspólny, czysty i nowoczesny styl: nowa czcionka, jasne i ciemne powierzchnie, karty i spokojne kolory." },
        ],
        more: [
          "Stella nie twierdzi już, że wylogowano Cię z Gemini, gdy komputer jest po prostu zajęty.",
          "Powiadomienia nad polem wiadomości, takie jak logowanie do Claude, wyświetlają się teraz na pełnej, czytelnej karcie.",
          "Długie czaty zachowują więcej kontekstu, gdy narzędzia Stelli zmieniają się w trakcie rozmowy, więc odpowiedzi przychodzą szybciej i zużywają mniej Twojego planu.",
        ],
      },
      sv: {
        title: "Alltid-på Stella, och sidor som scrollar rätt",
        summary: "Med en topp-AI-plan ansluten kan Stella själv följa upp det som är öppet, sidorna hon ritar scrollar åt rätt håll och vyer får ett fräscht, modernt utseende.",
        highlights: [
          { title: "Always-on Stella", text: "Med Claude Max, en betald ChatGPT-plan eller Google AI Ultra ansluten kan du slå på Always-on Stella under Inställningar › Integritet. Stella följer då själv upp det som är öppet och går igenom din vecka, oftare när mycket händer, och sparar det hon hittar tills du är tillbaka. Hon skickar, betalar eller bokar aldrig något utan dig." },
          { title: "Sidor scrollar som du förväntar dig", text: "Vyer och sidor som Stella ritar scrollar nu åt rätt håll, hänger med styrplattan eller mushjulet och håller fästa rubriker på plats." },
          { title: "Ett fräscht utseende för vyer", text: "Vyer som Stella gör delar nu en ren, modern stil: nytt typsnitt, ljusa och mörka ytor, kort och lugna färger." },
        ],
        more: [
          "Stella säger inte längre att du är utloggad från Gemini när datorn bara är upptagen.",
          "Meddelanden ovanför meddelanderutan, som inloggning till Claude, visas nu på ett heltäckande kort som är lätt att läsa.",
          "Långa chattar behåller mer sammanhang när Stellas verktyg ändras mitt i samtalet, så svaren kommer snabbare och drar mindre av din plan.",
        ],
      },
      nb: {
        title: "Alltid-på Stella, og sider som ruller riktig",
        summary: "Med en topp-AI-plan tilkoblet kan Stella selv følge opp det som er åpent, sidene hun tegner ruller riktig vei, og visninger får et friskt, moderne utseende.",
        highlights: [
          { title: "Always-on Stella", text: "Med Claude Max, en betalt ChatGPT-plan eller Google AI Ultra tilkoblet kan du slå på Always-on Stella under Innstillinger › Personvern. Stella følger da selv opp det som er åpent og ser over uken din, oftere når mye skjer, og tar vare på det hun finner til du er tilbake. Hun sender, betaler eller bestiller aldri noe uten deg." },
          { title: "Sider ruller slik du forventer", text: "Visninger og sider som Stella tegner, ruller nå riktig vei, henger med styreflaten eller musehjulet og holder festede overskrifter på plass." },
          { title: "Et friskt utseende for visninger", text: "Visninger Stella lager, deler nå en ren, moderne stil: ny skrift, lyse og mørke flater, kort og rolige farger." },
        ],
        more: [
          "Stella sier ikke lenger at du er logget ut av Gemini når datamaskinen bare er opptatt.",
          "Varsler over meldingsfeltet, som innlogging i Claude, vises nå på et heldekkende kort som er lett å lese.",
          "Lange chatter beholder mer sammenheng når Stellas verktøy endres midt i samtalen, så svarene kommer raskere og bruker mindre av planen din.",
        ],
      },
      da: {
        title: "Altid-tændt Stella, og sider der ruller rigtigt",
        summary: "Med en top-AI-plan tilsluttet kan Stella selv følge op på det, der er åbent, siderne hun tegner ruller den rigtige vej, og visninger får et frisk, moderne udseende.",
        highlights: [
          { title: "Always-on Stella", text: "Med Claude Max, en betalt ChatGPT-plan eller Google AI Ultra tilsluttet kan du slå Always-on Stella til under Indstillinger › Privatliv. Stella følger så selv op på det, der er åbent, og ser din uge igennem, oftere når der sker meget, og gemmer det, hun finder, til du er tilbage. Hun sender, betaler eller booker aldrig noget uden dig." },
          { title: "Sider ruller, som du forventer", text: "Visninger og sider, som Stella tegner, ruller nu den rigtige vej, følger med touchpladen eller musehjulet og holder fastgjorte overskrifter på plads." },
          { title: "Et frisk udseende til visninger", text: "Visninger, som Stella laver, deler nu en ren, moderne stil: ny skrift, lyse og mørke flader, kort og rolige farver." },
        ],
        more: [
          "Stella siger ikke længere, at du er logget ud af Gemini, når computeren bare har travlt.",
          "Meddelelser over beskedfeltet, som login til Claude, vises nu på et massivt kort, der er nemt at læse.",
          "Lange chats beholder mere sammenhæng, når Stellas værktøjer ændrer sig midt i samtalen, så svarene kommer hurtigere og bruger mindre af din plan.",
        ],
      },
      fi: {
        title: "Aina päällä oleva Stella ja oikein vierivät sivut",
        summary: "Kun huipputason tekoälytilaus on yhdistetty, Stella voi itse seurata avoimia asioita, hänen piirtämänsä sivut vierivät oikeaan suuntaan ja näkymät saavat raikkaan, modernin ilmeen.",
        highlights: [
          { title: "Always-on Stella", text: "Kun Claude Max, maksullinen ChatGPT-tilaus tai Google AI Ultra on yhdistetty, voit ottaa Always-on Stella -asetuksen käyttöön kohdassa Asetukset › Tietosuoja. Stella seuraa silloin itse avoimia asioita ja käy viikkosi läpi, useammin kun tapahtuu paljon, ja säästää löytämänsä siihen asti, kun palaat. Hän ei koskaan lähetä, maksa tai varaa mitään ilman sinua." },
          { title: "Sivut vierivät odotetusti", text: "Stellan piirtämät näkymät ja sivut vierivät nyt oikeaan suuntaan, pysyvät kosketuslevyn tai hiiren rullan tahdissa ja pitävät kiinnitetyt otsikot paikallaan." },
          { title: "Näkymille raikas ilme", text: "Stellan tekemät näkymät jakavat nyt selkeän, modernin tyylin: uusi kirjasin, vaaleat ja tummat pinnat, kortit ja rauhalliset värit." },
        ],
        more: [
          "Stella ei enää väitä, että olet kirjautunut ulos Geministä, kun tietokone on vain kiireinen.",
          "Viestikentän yläpuolella olevat ilmoitukset, kuten kirjautuminen Claudeen, näkyvät nyt umpinaisella, helppolukuisella kortilla.",
          "Pitkät keskustelut säilyttävät enemmän kontekstia, kun Stellan työkalut muuttuvat kesken keskustelun, joten vastaukset tulevat nopeammin ja kuluttavat vähemmän tilaustasi.",
        ],
      },
      cs: {
        title: "Stella stále ve střehu a stránky, které se posouvají správně",
        summary: "S připojeným nejvyšším tarifem AI může Stella sama dotahovat rozdělané věci, stránky, které kreslí, se posouvají správným směrem a zobrazení dostala svěží moderní vzhled.",
        highlights: [
          { title: "Always-on Stella", text: "S připojeným Claude Max, placeným tarifem ChatGPT nebo Google AI Ultra můžete v Nastavení › Soukromí zapnout Always-on Stella. Stella pak sama dotahuje rozdělané věci a prochází váš týden, častěji, když se toho děje hodně, a co najde, si nechá na váš návrat. Nikdy nic neposílá, neplatí ani nerezervuje bez vás." },
          { title: "Stránky se posouvají, jak čekáte", text: "Zobrazení a stránky, které Stella kreslí, se nyní posouvají správným směrem, stíhají touchpad i kolečko myši a připnuté nadpisy drží na místě." },
          { title: "Svěží vzhled zobrazení", text: "Zobrazení, která Stella vytváří, mají nyní společný čistý a moderní styl: nové písmo, světlé i tmavé plochy, karty a klidné barvy." },
        ],
        more: [
          "Stella už neohlásí, že jste odhlášeni z Gemini, když je počítač jen vytížený.",
          "Upozornění nad polem zprávy, například přihlášení ke Claude, se nyní zobrazují na plné, dobře čitelné kartě.",
          "Dlouhé chaty si uchovají více kontextu, když se nástroje Stelly změní uprostřed konverzace, takže odpovědi přijdou rychleji a spotřebují méně z vašeho tarifu.",
        ],
      },
      el: {
        title: "Η Stella πάντα σε εγρήγορση, και σελίδες που κυλούν σωστά",
        summary: "Με συνδεδεμένο ένα κορυφαίο πρόγραμμα AI, η Stella μπορεί να παρακολουθεί μόνη της ό,τι εκκρεμεί, οι σελίδες που σχεδιάζει κυλούν προς τη σωστή κατεύθυνση και οι προβολές αποκτούν φρέσκια, σύγχρονη εμφάνιση.",
        highlights: [
          { title: "Always-on Stella", text: "Με συνδεδεμένο το Claude Max, ένα επί πληρωμή πρόγραμμα ChatGPT ή το Google AI Ultra, μπορείτε να ενεργοποιήσετε τη λειτουργία «Always-on Stella» στις Ρυθμίσεις › Απόρρητο. Η Stella παρακολουθεί τότε μόνη της ό,τι εκκρεμεί και ρίχνει μια ματιά στην εβδομάδα σας, πιο συχνά όταν συμβαίνουν πολλά, και κρατά ό,τι βρει για όταν επιστρέψετε. Ποτέ δεν στέλνει, δεν ξοδεύει και δεν κάνει κράτηση χωρίς εσάς." },
          { title: "Οι σελίδες κυλούν όπως περιμένετε", text: "Οι προβολές και οι σελίδες που σχεδιάζει η Stella κυλούν πλέον προς τη σωστή κατεύθυνση, ακολουθούν χωρίς καθυστέρηση το trackpad ή τη ροδέλα του ποντικιού και κρατούν στη θέση τους τις καρφιτσωμένες κεφαλίδες." },
          { title: "Φρέσκια εμφάνιση για τις προβολές", text: "Οι προβολές που φτιάχνει η Stella έχουν πλέον κοινό, καθαρό και σύγχρονο στιλ: νέα γραμματοσειρά, φωτεινές και σκούρες επιφάνειες, κάρτες και ήρεμα χρώματα." },
        ],
        more: [
          "Η Stella δεν λέει πια ότι αποσυνδεθήκατε από το Gemini όταν ο υπολογιστής είναι απλώς απασχολημένος.",
          "Οι ειδοποιήσεις πάνω από το πεδίο μηνύματος, όπως η σύνδεση στο Claude, εμφανίζονται πλέον σε συμπαγή κάρτα που διαβάζεται εύκολα.",
          "Οι μεγάλες συνομιλίες κρατούν περισσότερο πλαίσιο όταν τα εργαλεία της Stella αλλάζουν στη μέση, έτσι οι απαντήσεις έρχονται πιο γρήγορα και καταναλώνουν λιγότερο από το πρόγραμμά σας.",
        ],
      },
      tr: {
        title: "Her zaman açık Stella ve doğru kayan sayfalar",
        summary: "Üst düzey bir yapay zekâ planı bağlıyken Stella açık kalan işleri kendisi takip edebilir, çizdiği sayfalar doğru yöne kayar ve görünümler taze, modern bir görünüme kavuşur.",
        highlights: [
          { title: "Always-on Stella", text: "Claude Max, ücretli bir ChatGPT planı veya Google AI Ultra bağlıyken Ayarlar › Gizlilik bölümünden Always-on Stella modunu açabilirsiniz. Stella açık kalan işleri kendisi takip eder ve haftanıza göz atar; işler yoğunken daha sık yapar ve bulduklarını siz dönene kadar saklar. Siz olmadan asla bir şey göndermez, harcamaz veya rezervasyon yapmaz." },
          { title: "Sayfalar beklediğiniz gibi kayar", text: "Stella'nın çizdiği görünümler ve sayfalar artık doğru yöne kayar, izleme dörtgenine veya fare tekerleğine gecikmeden yetişir ve sabitlenmiş başlıkları yerinde tutar." },
          { title: "Görünümler için taze bir görünüm", text: "Stella'nın yaptığı görünümler artık temiz ve modern bir tarzı paylaşıyor: yeni yazı tipi, açık ve koyu yüzeyler, kartlar ve sakin renkler." },
        ],
        more: [
          "Bilgisayarınız yalnızca meşgulken Stella artık Gemini oturumunuzun kapandığını söylemiyor.",
          "Claude'da oturum açma gibi mesaj kutusunun üstündeki bildirimler artık okunması kolay, dolu bir kartta görünüyor.",
          "Uzun sohbetler, Stella'nın araçları konuşmanın ortasında değiştiğinde daha fazla bağlamı korur; böylece yanıtlar daha hızlı gelir ve planınızdan daha az harcar.",
        ],
      },
      ro: {
        title: "Stella mereu activă și pagini care se derulează corect",
        summary: "Cu un plan AI de top conectat, Stella poate urmări singură lucrurile rămase deschise, paginile pe care le desenează se derulează în direcția corectă, iar vizualizările primesc un aspect proaspăt și modern.",
        highlights: [
          { title: "Always-on Stella", text: "Cu Claude Max, un plan ChatGPT plătit sau Google AI Ultra conectat, poți activa Always-on Stella din Setări › Confidențialitate. Stella urmărește atunci singură lucrurile rămase deschise și îți trece în revistă săptămâna, mai des când se întâmplă multe, și păstrează ce găsește pentru când te întorci. Nu trimite, nu cheltuiește și nu rezervă nimic fără tine." },
          { title: "Paginile se derulează cum te aștepți", text: "Vizualizările și paginile desenate de Stella se derulează acum în direcția corectă, țin pasul cu trackpadul sau rotița mouse-ului și păstrează la locul lor anteturile fixate." },
          { title: "Un aspect proaspăt pentru vizualizări", text: "Vizualizările create de Stella au acum un stil comun, curat și modern: font nou, suprafețe deschise și închise, carduri și culori calme." },
        ],
        more: [
          "Stella nu mai spune că ai ieșit din contul Gemini când computerul este doar ocupat.",
          "Notificările de deasupra casetei de mesaj, cum ar fi conectarea la Claude, apar acum pe un card plin, ușor de citit.",
          "Conversațiile lungi păstrează mai mult context când instrumentele Stellei se schimbă pe parcurs, așa că răspunsurile vin mai repede și consumă mai puțin din planul tău.",
        ],
      },
      hu: {
        title: "Mindig bekapcsolt Stella és helyesen görgő oldalak",
        summary: "Csúcskategóriás MI-előfizetéssel Stella maga követi a nyitott ügyeket, az általa rajzolt oldalak a helyes irányba görögnek, a nézetek pedig friss, modern megjelenést kapnak.",
        highlights: [
          { title: "Always-on Stella", text: "Ha a Claude Max, egy fizetős ChatGPT-előfizetés vagy a Google AI Ultra csatlakoztatva van, a Beállítások › Adatvédelem alatt bekapcsolhatod az Always-on Stella módot. Stella ekkor maga követi a nyitott ügyeket és átnézi a hetedet, gyakrabban, ha sok minden történik, és amit talál, megőrzi, amíg visszatérsz. Nélküled soha nem küld, nem fizet és nem foglal semmit." },
          { title: "Az oldalak úgy görögnek, ahogy várod", text: "A Stella által rajzolt nézetek és oldalak most a helyes irányba görögnek, késés nélkül követik az érintőpadot vagy az egérgörgőt, és a rögzített fejléceket a helyükön tartják." },
          { title: "Friss megjelenés a nézeteknek", text: "A Stella által készített nézetek most közös, letisztult, modern stílust kaptak: új betűtípus, világos és sötét felületek, kártyák és nyugodt színek." },
        ],
        more: [
          "Stella már nem állítja, hogy kijelentkeztél a Geminiből, amikor a számítógéped csak elfoglalt.",
          "Az üzenetmező feletti értesítések, például a Claude-bejelentkezés, most tömör, könnyen olvasható kártyán jelennek meg.",
          "A hosszú csevegések több kontextust őriznek meg, ha Stella eszközei a beszélgetés közben változnak, így a válaszok gyorsabban érkeznek, és kevesebbet használnak az előfizetésedből.",
        ],
      },
      ar: {
        title: "Stella الدائمة التشغيل، وصفحات تتمرّر بشكل صحيح",
        summary: "مع ربط خطة ذكاء اصطناعي من الفئة العليا، يمكن لـ Stella متابعة الأمور المعلّقة بنفسها، وتتمرّر الصفحات التي ترسمها في الاتجاه الصحيح، وتحصل طرق العرض على مظهر عصري جديد.",
        highlights: [
          { title: "Always-on Stella", text: "عند ربط Claude Max أو خطة ChatGPT مدفوعة أو Google AI Ultra، يمكنك تشغيل وضع «Always-on Stella» من الإعدادات › الخصوصية. ستتابع Stella الأمور المعلّقة بنفسها وتراجع أسبوعك، وتفعل ذلك أكثر عندما تكثر الأمور، وتحتفظ بما تجده إلى أن تعود. لن ترسل أو تنفق أو تحجز أي شيء من دونك أبدًا." },
          { title: "صفحات تتمرّر كما تتوقع", text: "أصبحت طرق العرض والصفحات التي ترسمها Stella تتمرّر في الاتجاه الصحيح، وتواكب لوحة اللمس أو عجلة الفأرة دون تأخير، وتُبقي العناوين المثبّتة في مكانها." },
          { title: "مظهر جديد لطرق العرض", text: "تتشارك طرق العرض التي تصنعها Stella الآن أسلوبًا نظيفًا وعصريًا: خط جديد، وأسطح فاتحة وداكنة، وبطاقات، وألوان هادئة." },
        ],
        more: [
          "لم تعد Stella تقول إنك سجّلت الخروج من Gemini عندما يكون حاسوبك مشغولًا فقط.",
          "تظهر التنبيهات فوق مربع الرسالة، مثل تسجيل الدخول إلى Claude، الآن على بطاقة مصمتة سهلة القراءة.",
          "تحتفظ المحادثات الطويلة بسياق أكثر عندما تتغيّر أدوات Stella في منتصف المحادثة، فتصل الردود أسرع وتستهلك أقل من خطتك.",
        ],
      },
      hi: {
        title: "हमेशा चालू Stella, और सही ढंग से स्क्रॉल होने वाले पेज",
        summary: "टॉप AI प्लान जुड़ा हो तो Stella अधूरे कामों पर खुद नज़र रख सकती है, उसके बनाए पेज सही दिशा में स्क्रॉल होते हैं, और व्यू को नया आधुनिक रूप मिला है।",
        highlights: [
          { title: "Always-on Stella", text: "Claude Max, ChatGPT का पेड प्लान या Google AI Ultra जुड़ा हो तो आप सेटिंग्स › गोपनीयता में 'Always-on Stella' ऑन कर सकते हैं। फिर Stella अधूरे कामों पर खुद फ़ॉलो-अप करती है और आपके हफ़्ते पर नज़र डालती है, जब बहुत कुछ चल रहा हो तो ज़्यादा बार, और जो मिलता है उसे आपके लौटने तक संभालकर रखती है। वह आपके बिना कभी कुछ भेजती, ख़र्च या बुक नहीं करती।" },
          { title: "पेज वैसे ही स्क्रॉल होते हैं जैसा आप चाहते हैं", text: "Stella के बनाए व्यू और पेज अब सही दिशा में स्क्रॉल होते हैं, ट्रैकपैड या माउस व्हील के साथ बिना देरी चलते हैं, और पिन किए गए हेडर अपनी जगह पर रहते हैं।" },
          { title: "व्यू का नया रूप", text: "Stella के बनाए व्यू अब एक साफ़, आधुनिक शैली में हैं: नया फ़ॉन्ट, हल्की और गहरी सतहें, कार्ड और शांत रंग।" },
        ],
        more: [
          "जब आपका कंप्यूटर बस व्यस्त हो, तब Stella अब यह नहीं कहती कि आप Gemini से साइन आउट हो गए हैं।",
          "मैसेज बॉक्स के ऊपर की सूचनाएँ, जैसे Claude में साइन इन, अब एक ठोस कार्ड पर दिखती हैं जिसे पढ़ना आसान है।",
          "बातचीत के बीच Stella के टूल बदलने पर भी लंबी चैट ज़्यादा संदर्भ बनाए रखती हैं, इसलिए जवाब जल्दी आते हैं और आपके प्लान का कम इस्तेमाल होता है।",
        ],
      },
      id: {
        title: "Stella yang selalu aktif, dan halaman yang menggulir dengan benar",
        summary: "Dengan paket AI teratas terhubung, Stella bisa menindaklanjuti hal yang masih terbuka sendiri, halaman yang ia gambar menggulir ke arah yang benar, dan tampilan mendapat wajah baru yang modern.",
        highlights: [
          { title: "Always-on Stella", text: "Dengan Claude Max, paket ChatGPT berbayar, atau Google AI Ultra terhubung, Anda bisa menyalakan Always-on Stella di Pengaturan › Privasi. Stella lalu menindaklanjuti hal yang masih terbuka sendiri dan meninjau minggu Anda, lebih sering saat banyak yang berlangsung, dan menyimpan temuannya sampai Anda kembali. Ia tidak pernah mengirim, membelanjakan, atau memesan apa pun tanpa Anda." },
          { title: "Halaman menggulir sesuai harapan", text: "Tampilan dan halaman yang digambar Stella kini menggulir ke arah yang benar, mengikuti trackpad atau roda mouse tanpa jeda, dan menjaga judul yang disematkan tetap di tempatnya." },
          { title: "Wajah baru untuk tampilan", text: "Tampilan yang dibuat Stella kini memakai gaya yang bersih dan modern: huruf baru, permukaan terang dan gelap, kartu, serta warna yang tenang." },
        ],
        more: [
          "Stella tidak lagi mengatakan Anda keluar dari Gemini saat komputer hanya sedang sibuk.",
          "Pemberitahuan di atas kotak pesan, seperti masuk ke Claude, kini tampil di kartu padat yang mudah dibaca.",
          "Obrolan panjang menyimpan lebih banyak konteks saat alat Stella berubah di tengah percakapan, sehingga balasan datang lebih cepat dan memakai lebih sedikit kuota paket Anda.",
        ],
      },
      vi: {
        title: "Stella luôn bật, và trang cuộn đúng chiều",
        summary: "Khi đã kết nối gói AI cao cấp, Stella có thể tự theo dõi những việc còn dang dở, các trang cô vẽ cuộn đúng chiều, và chế độ xem có diện mạo hiện đại mới.",
        highlights: [
          { title: "Always-on Stella", text: "Khi đã kết nối Claude Max, gói ChatGPT trả phí hoặc Google AI Ultra, bạn có thể bật Always-on Stella trong Cài đặt › Quyền riêng tư. Khi đó Stella tự theo dõi những việc còn dang dở và xem qua tuần của bạn, thường xuyên hơn khi có nhiều việc, rồi giữ lại những gì tìm được cho đến khi bạn quay lại. Cô không bao giờ gửi, chi tiêu hay đặt chỗ mà không có bạn." },
          { title: "Trang cuộn như bạn mong đợi", text: "Các chế độ xem và trang do Stella vẽ giờ cuộn đúng chiều, theo kịp bàn di chuột hoặc con lăn chuột và giữ nguyên các tiêu đề được ghim." },
          { title: "Diện mạo mới cho chế độ xem", text: "Các chế độ xem do Stella tạo giờ dùng chung một phong cách gọn gàng, hiện đại: phông chữ mới, bề mặt sáng và tối, thẻ và màu sắc dịu." },
        ],
        more: [
          "Stella không còn báo bạn đã đăng xuất khỏi Gemini khi máy tính chỉ đang bận.",
          "Các thông báo phía trên ô tin nhắn, như đăng nhập Claude, giờ nằm trên một thẻ đặc, dễ đọc.",
          "Các cuộc trò chuyện dài giữ được nhiều ngữ cảnh hơn khi công cụ của Stella thay đổi giữa chừng, nên câu trả lời đến nhanh hơn và tốn ít hạn mức gói của bạn hơn.",
        ],
      },
      th: {
        title: "Stella ที่เปิดอยู่ตลอด และหน้าที่เลื่อนได้ถูกทาง",
        summary: "เมื่อเชื่อมต่อแพ็กเกจ AI ระดับสูงสุด Stella จะติดตามเรื่องที่ค้างอยู่ได้เอง หน้าที่เธอวาดจะเลื่อนไปในทิศทางที่ถูกต้อง และมุมมองได้รูปลักษณ์ทันสมัยแบบใหม่",
        highlights: [
          { title: "Always-on Stella", text: "เมื่อเชื่อมต่อ Claude Max, แพ็กเกจ ChatGPT แบบชำระเงิน หรือ Google AI Ultra คุณสามารถเปิด 'Always-on Stella' ได้ที่การตั้งค่า › ความเป็นส่วนตัว จากนั้น Stella จะติดตามเรื่องที่ค้างอยู่เองและทบทวนสัปดาห์ของคุณ บ่อยขึ้นเมื่อมีเรื่องมาก และเก็บสิ่งที่พบไว้จนกว่าคุณจะกลับมา เธอจะไม่ส่ง ใช้จ่าย หรือจองสิ่งใดโดยไม่มีคุณ" },
          { title: "หน้าเลื่อนได้อย่างที่คุณคาด", text: "มุมมองและหน้าที่ Stella วาดจะเลื่อนไปในทิศทางที่ถูกต้องแล้ว ตามทันแทร็กแพดหรือล้อเมาส์โดยไม่หน่วง และตรึงหัวข้อที่ปักหมุดไว้ให้อยู่กับที่" },
          { title: "รูปลักษณ์ใหม่ของมุมมอง", text: "มุมมองที่ Stella สร้างใช้สไตล์เดียวกันที่สะอาดและทันสมัย: ฟอนต์ใหม่ พื้นผิวสว่างและมืด การ์ด และสีที่สบายตา" },
        ],
        more: [
          "Stella จะไม่บอกว่าคุณออกจากระบบ Gemini แล้ว เมื่อคอมพิวเตอร์แค่กำลังทำงานหนัก",
          "การแจ้งเตือนเหนือช่องข้อความ เช่น การลงชื่อเข้าใช้ Claude จะแสดงบนการ์ดทึบที่อ่านง่าย",
          "แชตยาว ๆ เก็บบริบทได้มากขึ้นเมื่อเครื่องมือของ Stella เปลี่ยนกลางบทสนทนา คำตอบจึงมาเร็วขึ้นและใช้แพ็กเกจของคุณน้อยลง",
        ],
      },
      he: {
        title: "Stella שתמיד פעילה, ודפים שנגללים נכון",
        summary: "עם תוכנית AI מהשורה הראשונה מחוברת, Stella יכולה לעקוב בעצמה אחרי עניינים פתוחים, הדפים שהיא מציירת נגללים לכיוון הנכון, ולתצוגות יש מראה מודרני ורענן.",
        highlights: [
          { title: "Always-on Stella", text: "עם Claude Max, תוכנית ChatGPT בתשלום או Google AI Ultra מחוברים, אפשר להפעיל את 'Always-on Stella' בהגדרות › פרטיות. Stella תעקוב אז בעצמה אחרי עניינים פתוחים ותעבור על השבוע שלך, לעיתים קרובות יותר כשקורים הרבה דברים, ותשמור את מה שמצאה עד שתחזור. היא אף פעם לא שולחת, מוציאה כסף או מזמינה דבר בלעדיך." },
          { title: "דפים נגללים כמו שציפית", text: "התצוגות והדפים ש-Stella מציירת נגללים עכשיו לכיוון הנכון, עומדים בקצב משטח המגע או גלגלת העכבר ומשאירים כותרות מוצמדות במקומן." },
          { title: "מראה רענן לתצוגות", text: "לתצוגות ש-Stella יוצרת יש עכשיו סגנון משותף, נקי ומודרני: גופן חדש, משטחים בהירים וכהים, כרטיסים וצבעים רגועים." },
        ],
        more: [
          "Stella כבר לא אומרת שהתנתקת מ-Gemini כשהמחשב פשוט עסוק.",
          "הודעות מעל תיבת ההודעה, כמו התחברות ל-Claude, מופיעות עכשיו על כרטיס אטום וקל לקריאה.",
          "שיחות ארוכות שומרות יותר הקשר כשהכלים של Stella משתנים באמצע השיחה, כך שהתשובות מגיעות מהר יותר ומנצלות פחות מהתוכנית שלך.",
        ],
      },
    },
  },
  {
    date: "2026-12-09",
    release: 101,
    at: "2026-12-09T08:35:56.000Z",
    title: "A steadier Stella, and pages you can share",
    summary: "Stella's working mark no longer flickers, full-page Views you share open from their link, and a View that misbehaves can't slow Stella down.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      { title: "A steady working mark", text: "The Stella mark that shows while she works no longer flickers or blanks out when her status changes. It moves smoothly from one pose to the next." },
      { title: "Shared pages open from their link", text: "Full-page Views and Apps you share now open from their link in any browser, filling the page edge to edge." },
      { title: "Views stay in their lane", text: "A View that uses too much memory or writes endless log lines now stops or quiets down with a clear message, and Stella stays quick around it." },
    ],
    translations: {
      es: {
        title: "Una Stella más estable y páginas que puedes compartir",
        summary: "La marca de trabajo de Stella ya no parpadea, las vistas de página completa que compartes se abren desde su enlace y una vista que falla no puede ralentizar a Stella.",
        highlights: [
          { title: "Una marca de trabajo estable", text: "La marca de Stella que aparece mientras trabaja ya no parpadea ni desaparece cuando cambia su estado. Pasa con suavidad de una pose a la siguiente." },
          { title: "Las páginas compartidas se abren desde su enlace", text: "Las vistas y apps de página completa que compartes ahora se abren desde su enlace en cualquier navegador y ocupan toda la página." },
          { title: "Las vistas no se pasan de la raya", text: "Una vista que usa demasiada memoria o escribe registros sin fin ahora se detiene o se calma con un mensaje claro, y Stella sigue rápida a su alrededor." },
        ],
      },
      fr: {
        title: "Une Stella plus stable, et des pages à partager",
        summary: "Le repère de travail de Stella ne clignote plus, les vues pleine page que vous partagez s'ouvrent depuis leur lien, et une vue qui se comporte mal ne peut plus ralentir Stella.",
        highlights: [
          { title: "Un repère de travail stable", text: "Le repère de Stella affiché pendant qu'elle travaille ne clignote plus et ne disparaît plus quand son statut change. Il passe en douceur d'une pose à l'autre." },
          { title: "Les pages partagées s'ouvrent depuis leur lien", text: "Les vues et apps pleine page que vous partagez s'ouvrent maintenant depuis leur lien dans n'importe quel navigateur, en occupant toute la page." },
          { title: "Les vues restent à leur place", text: "Une vue qui utilise trop de mémoire ou écrit des journaux sans fin s'arrête ou se calme désormais avec un message clair, et Stella reste rapide autour d'elle." },
        ],
      },
      de: {
        title: "Eine ruhigere Stella und Seiten zum Teilen",
        summary: "Stellas Arbeitszeichen flackert nicht mehr, ganzseitige Ansichten, die du teilst, öffnen über ihren Link, und eine fehlerhafte Ansicht kann Stella nicht mehr ausbremsen.",
        highlights: [
          { title: "Ein ruhiges Arbeitszeichen", text: "Das Stella-Zeichen, das erscheint, während sie arbeitet, flackert nicht mehr und verschwindet nicht, wenn sich ihr Status ändert. Es wechselt weich von einer Pose zur nächsten." },
          { title: "Geteilte Seiten öffnen über ihren Link", text: "Ganzseitige Ansichten und Apps, die du teilst, öffnen jetzt über ihren Link in jedem Browser und füllen die ganze Seite." },
          { title: "Ansichten bleiben in ihren Grenzen", text: "Eine Ansicht, die zu viel Speicher braucht oder endlos Protokollzeilen schreibt, stoppt oder wird jetzt mit einer klaren Meldung leiser, und Stella bleibt dabei schnell." },
        ],
      },
      it: {
        title: "Una Stella più stabile e pagine da condividere",
        summary: "Il segno di lavoro di Stella non sfarfalla più, le viste a pagina intera che condividi si aprono dal loro link e una vista che si comporta male non può rallentare Stella.",
        highlights: [
          { title: "Un segno di lavoro stabile", text: "Il segno di Stella che appare mentre lavora non sfarfalla più e non scompare quando cambia il suo stato. Passa con fluidità da una posa all'altra." },
          { title: "Le pagine condivise si aprono dal loro link", text: "Le viste e le app a pagina intera che condividi ora si aprono dal loro link in qualsiasi browser e riempiono tutta la pagina." },
          { title: "Le viste restano al loro posto", text: "Una vista che usa troppa memoria o scrive log senza fine ora si ferma o si calma con un messaggio chiaro, e Stella resta veloce intorno a lei." },
        ],
      },
      pt: {
        title: "Uma Stella mais estável e páginas para partilhar",
        summary: "O sinal de trabalho da Stella já não pisca, as vistas de página inteira que partilhas abrem a partir do link e uma vista com problemas já não consegue tornar a Stella lenta.",
        highlights: [
          { title: "Um sinal de trabalho estável", text: "O sinal da Stella que aparece enquanto ela trabalha já não pisca nem desaparece quando o estado muda. Passa suavemente de uma pose para a seguinte." },
          { title: "Páginas partilhadas abrem a partir do link", text: "As vistas e apps de página inteira que partilhas abrem agora a partir do link em qualquer navegador, ocupando a página toda." },
          { title: "As vistas ficam no seu lugar", text: "Uma vista que usa memória a mais ou escreve registos sem fim agora para ou acalma com uma mensagem clara, e a Stella continua rápida à volta dela." },
        ],
      },
      nl: {
        title: "Een rustigere Stella en pagina's om te delen",
        summary: "Stella's werkteken knippert niet meer, weergaven als volledige pagina die je deelt openen via hun link, en een weergave die misgaat kan Stella niet meer vertragen.",
        highlights: [
          { title: "Een rustig werkteken", text: "Het Stella-teken dat verschijnt terwijl ze werkt, knippert niet meer en valt niet weg als haar status verandert. Het gaat soepel van de ene pose naar de volgende." },
          { title: "Gedeelde pagina's openen via hun link", text: "Weergaven en apps als volledige pagina die je deelt, openen nu via hun link in elke browser en vullen de hele pagina." },
          { title: "Weergaven blijven binnen de lijntjes", text: "Een weergave die te veel geheugen gebruikt of eindeloos logregels schrijft, stopt nu of wordt rustiger met een duidelijke melding, en Stella blijft er snel omheen." },
        ],
      },
      ru: {
        title: "Более спокойная Stella и страницы, которыми можно поделиться",
        summary: "Знак работы Stella больше не мерцает, полностраничные представления, которыми вы делитесь, открываются по ссылке, а сбойное представление больше не может замедлить Stella.",
        highlights: [
          { title: "Ровный знак работы", text: "Знак Stella, который виден, пока она работает, больше не мерцает и не пропадает при смене статуса. Он плавно переходит из одной позы в другую." },
          { title: "Общие страницы открываются по ссылке", text: "Полностраничные представления и приложения, которыми вы делитесь, теперь открываются по ссылке в любом браузере и занимают всю страницу." },
          { title: "Представления знают меру", text: "Представление, которое берёт слишком много памяти или пишет бесконечные строки журнала, теперь останавливается или затихает с понятным сообщением, а Stella остаётся быстрой." },
        ],
      },
      ja: {
        title: "より安定した Stella と、共有できるページ",
        summary: "Stella の作業中マークがちらつかなくなり、共有したページ全体のビューはリンクから開けるようになり、不具合のあるビューが Stella を遅くすることもなくなりました。",
        highlights: [
          { title: "落ち着いた作業中マーク", text: "Stella が作業中に表示されるマークは、状態が変わってもちらついたり消えたりしなくなりました。ポーズから次のポーズへなめらかに移ります。" },
          { title: "共有したページはリンクから開く", text: "共有したページ全体のビューやアプリは、どのブラウザでもリンクから開き、ページいっぱいに表示されるようになりました。" },
          { title: "ビューは決まりを守る", text: "メモリを使いすぎたりログを延々と書き続けたりするビューは、わかりやすいメッセージとともに止まるか静かになり、Stella はその間も軽快なままです。" },
        ],
      },
      "zh-Hans": {
        title: "更稳定的 Stella，以及可以分享的页面",
        summary: "Stella 的工作标志不再闪烁，你分享的整页视图可以通过链接打开，出问题的视图也不会再拖慢 Stella。",
        highlights: [
          { title: "稳定的工作标志", text: "Stella 工作时显示的标志在状态变化时不再闪烁或消失，而是从一个姿态平滑过渡到下一个。" },
          { title: "分享的页面可通过链接打开", text: "你分享的整页视图和应用现在可以在任何浏览器中通过链接打开，并铺满整个页面。" },
          { title: "视图守好自己的边界", text: "占用内存过多或不停写日志的视图，现在会停下或安静下来并给出清楚的提示，Stella 依然保持流畅。" },
        ],
      },
      "zh-Hant": {
        title: "更穩定的 Stella，以及可以分享的頁面",
        summary: "Stella 的工作標誌不再閃爍，你分享的整頁檢視可以透過連結開啟，出問題的檢視也不會再拖慢 Stella。",
        highlights: [
          { title: "穩定的工作標誌", text: "Stella 工作時顯示的標誌在狀態改變時不再閃爍或消失，而是從一個姿態平順過渡到下一個。" },
          { title: "分享的頁面可透過連結開啟", text: "你分享的整頁檢視和應用程式現在可以在任何瀏覽器中透過連結開啟，並填滿整個頁面。" },
          { title: "檢視守好自己的界線", text: "佔用太多記憶體或不停寫入記錄的檢視，現在會停止或安靜下來並給出清楚的訊息，Stella 依然保持流暢。" },
        ],
      },
      ko: {
        title: "더 안정된 Stella, 그리고 공유할 수 있는 페이지",
        summary: "Stella의 작업 표시가 더 이상 깜박이지 않고, 공유한 전체 페이지 보기는 링크로 열리며, 문제가 있는 보기가 Stella를 느리게 만들지 못합니다.",
        highlights: [
          { title: "안정된 작업 표시", text: "Stella가 작업하는 동안 보이는 표시가 상태가 바뀌어도 깜박이거나 사라지지 않습니다. 한 자세에서 다음 자세로 부드럽게 넘어갑니다." },
          { title: "공유한 페이지가 링크로 열립니다", text: "공유한 전체 페이지 보기와 앱이 이제 어느 브라우저에서나 링크로 열리고 페이지를 가득 채웁니다." },
          { title: "보기는 정해진 선을 지킵니다", text: "메모리를 너무 많이 쓰거나 로그를 끝없이 쓰는 보기는 이제 분명한 메시지와 함께 멈추거나 조용해지고, Stella는 그동안에도 빠르게 움직입니다." },
        ],
      },
      pl: {
        title: "Spokojniejsza Stella i strony do udostępniania",
        summary: "Znak pracy Stelli już nie migocze, udostępnione widoki pełnostronicowe otwierają się z linku, a źle działający widok nie spowolni Stelli.",
        highlights: [
          { title: "Spokojny znak pracy", text: "Znak Stelli widoczny, gdy pracuje, nie migocze już ani nie znika, gdy zmienia się jej status. Płynnie przechodzi z jednej pozy do następnej." },
          { title: "Udostępnione strony otwierają się z linku", text: "Udostępniane widoki i aplikacje pełnostronicowe otwierają się teraz z linku w każdej przeglądarce i wypełniają całą stronę." },
          { title: "Widoki trzymają się granic", text: "Widok, który zużywa za dużo pamięci albo bez końca pisze dziennik, teraz zatrzymuje się lub cichnie z jasnym komunikatem, a Stella pozostaje przy tym szybka." },
        ],
      },
      sv: {
        title: "En lugnare Stella och sidor du kan dela",
        summary: "Stellas arbetsmärke flimrar inte längre, helsidesvyer du delar öppnas från sin länk och en vy som krånglar kan inte göra Stella långsam.",
        highlights: [
          { title: "Ett lugnt arbetsmärke", text: "Stellamärket som syns medan hon arbetar flimrar inte längre och försvinner inte när hennes status ändras. Det glider mjukt från en pose till nästa." },
          { title: "Delade sidor öppnas från sin länk", text: "Helsidesvyer och appar som du delar öppnas nu från sin länk i vilken webbläsare som helst och fyller hela sidan." },
          { title: "Vyer håller sig inom ramarna", text: "En vy som använder för mycket minne eller skriver loggrader i all oändlighet stannar nu eller tystnar med ett tydligt meddelande, och Stella förblir snabb runt den." },
        ],
      },
      nb: {
        title: "En roligere Stella og sider du kan dele",
        summary: "Stellas arbeidsmerke flimrer ikke lenger, helsidevisninger du deler, åpnes fra lenken sin, og en visning som oppfører seg rart, kan ikke gjøre Stella treg.",
        highlights: [
          { title: "Et rolig arbeidsmerke", text: "Stella-merket som vises mens hun jobber, flimrer ikke lenger og forsvinner ikke når statusen endres. Det glir mykt fra én positur til den neste." },
          { title: "Delte sider åpnes fra lenken sin", text: "Helsidevisninger og apper du deler, åpnes nå fra lenken sin i hvilken som helst nettleser og fyller hele siden." },
          { title: "Visninger holder seg innenfor", text: "En visning som bruker for mye minne eller skriver loggeliner uten stopp, stanser nå eller roer seg med en tydelig melding, og Stella holder seg rask rundt den." },
        ],
      },
      da: {
        title: "En roligere Stella og sider, du kan dele",
        summary: "Stellas arbejdsmærke flimrer ikke længere, helsidevisninger, du deler, åbner fra deres link, og en visning, der driller, kan ikke gøre Stella langsom.",
        highlights: [
          { title: "Et roligt arbejdsmærke", text: "Stella-mærket, der vises, mens hun arbejder, flimrer ikke længere og forsvinder ikke, når hendes status skifter. Det glider blødt fra én positur til den næste." },
          { title: "Delte sider åbner fra deres link", text: "Helsidevisninger og apps, du deler, åbner nu fra deres link i enhver browser og fylder hele siden." },
          { title: "Visninger holder sig inden for rammerne", text: "En visning, der bruger for meget hukommelse eller skriver loglinjer uden ende, stopper nu eller falder til ro med en tydelig besked, og Stella forbliver hurtig omkring den." },
        ],
      },
      fi: {
        title: "Rauhallisempi Stella ja jaettavia sivuja",
        summary: "Stellan työmerkki ei enää välky, jakamasi koko sivun näkymät aukeavat linkistään, eikä huonosti toimiva näkymä voi hidastaa Stellaa.",
        highlights: [
          { title: "Rauhallinen työmerkki", text: "Stellan merkki, joka näkyy hänen työskennellessään, ei enää välky tai katoa tilan vaihtuessa. Se siirtyy pehmeästi asennosta seuraavaan." },
          { title: "Jaetut sivut aukeavat linkistään", text: "Jakamasi koko sivun näkymät ja sovellukset aukeavat nyt linkistään missä tahansa selaimessa ja täyttävät koko sivun." },
          { title: "Näkymät pysyvät rajoissaan", text: "Näkymä, joka käyttää liikaa muistia tai kirjoittaa lokia loputtomiin, pysähtyy tai hiljenee nyt selkeän viestin kera, ja Stella pysyy nopeana sen ympärillä." },
        ],
      },
      cs: {
        title: "Klidnější Stella a stránky ke sdílení",
        summary: "Značka práce Stelly už nebliká, celostránková zobrazení, která sdílíte, se otevřou z odkazu, a zlobivé zobrazení už Stellu nezpomalí.",
        highlights: [
          { title: "Klidná značka práce", text: "Značka Stelly, která se ukazuje, když pracuje, už nebliká a nemizí, když se změní její stav. Plynule přechází z jedné pózy do další." },
          { title: "Sdílené stránky se otevřou z odkazu", text: "Celostránková zobrazení a aplikace, které sdílíte, se teď otevřou z odkazu v libovolném prohlížeči a vyplní celou stránku." },
          { title: "Zobrazení se drží v mezích", text: "Zobrazení, které spotřebuje příliš paměti nebo donekonečna zapisuje do protokolu, se teď zastaví nebo ztiší s jasnou zprávou a Stella zůstává rychlá." },
        ],
      },
      el: {
        title: "Μια πιο σταθερή Stella και σελίδες για κοινοποίηση",
        summary: "Το σήμα εργασίας της Stella δεν τρεμοπαίζει πια, οι προβολές πλήρους σελίδας που μοιράζεστε ανοίγουν από τον σύνδεσμό τους και μια προβολή που δυσλειτουργεί δεν μπορεί να καθυστερήσει τη Stella.",
        highlights: [
          { title: "Ένα σταθερό σήμα εργασίας", text: "Το σήμα της Stella που εμφανίζεται όσο δουλεύει δεν τρεμοπαίζει και δεν εξαφανίζεται πια όταν αλλάζει η κατάστασή της. Περνά ομαλά από τη μία πόζα στην επόμενη." },
          { title: "Οι κοινόχρηστες σελίδες ανοίγουν από τον σύνδεσμό τους", text: "Οι προβολές και οι εφαρμογές πλήρους σελίδας που μοιράζεστε ανοίγουν πλέον από τον σύνδεσμό τους σε οποιοδήποτε πρόγραμμα περιήγησης και γεμίζουν όλη τη σελίδα." },
          { title: "Οι προβολές μένουν στα όριά τους", text: "Μια προβολή που χρησιμοποιεί υπερβολική μνήμη ή γράφει ατελείωτες γραμμές καταγραφής πλέον σταματά ή ησυχάζει με ένα σαφές μήνυμα, και η Stella μένει γρήγορη γύρω της." },
        ],
      },
      tr: {
        title: "Daha sakin bir Stella ve paylaşabileceğin sayfalar",
        summary: "Stella'nın çalışma işareti artık titremiyor, paylaştığın tam sayfa görünümler bağlantılarından açılıyor ve sorunlu bir görünüm Stella'yı yavaşlatamıyor.",
        highlights: [
          { title: "Sakin bir çalışma işareti", text: "Stella çalışırken görünen işaret, durumu değiştiğinde artık titremiyor ya da kaybolmuyor. Bir pozdan diğerine yumuşakça geçiyor." },
          { title: "Paylaşılan sayfalar bağlantılarından açılır", text: "Paylaştığın tam sayfa görünümler ve uygulamalar artık her tarayıcıda bağlantılarından açılıyor ve sayfanın tamamını kaplıyor." },
          { title: "Görünümler sınırlarını biliyor", text: "Çok fazla bellek kullanan ya da durmadan günlük satırı yazan bir görünüm artık açık bir mesajla duruyor ya da sessizleşiyor ve Stella çevresinde hızlı kalıyor." },
        ],
      },
      ro: {
        title: "O Stella mai liniștită și pagini pe care le poți partaja",
        summary: "Semnul de lucru al Stellei nu mai pâlpâie, vizualizările pe toată pagina pe care le partajezi se deschid din link și o vizualizare care se poartă urât nu mai poate încetini Stella.",
        highlights: [
          { title: "Un semn de lucru liniștit", text: "Semnul Stellei care apare cât timp lucrează nu mai pâlpâie și nu mai dispare când i se schimbă starea. Trece lin de la o poziție la următoarea." },
          { title: "Paginile partajate se deschid din link", text: "Vizualizările și aplicațiile pe toată pagina pe care le partajezi se deschid acum din link în orice browser și umplu toată pagina." },
          { title: "Vizualizările își știu limitele", text: "O vizualizare care folosește prea multă memorie sau scrie la nesfârșit în jurnal acum se oprește sau se liniștește cu un mesaj clar, iar Stella rămâne rapidă în jurul ei." },
        ],
      },
      hu: {
        title: "Nyugodtabb Stella és megosztható oldalak",
        summary: "Stella munkajelzése már nem villog, a megosztott teljes oldalas nézetek a linkjükről nyílnak meg, és egy rosszul működő nézet nem lassíthatja le Stellát.",
        highlights: [
          { title: "Nyugodt munkajelzés", text: "A Stella-jel, amely munka közben látszik, már nem villog és nem tűnik el, amikor változik az állapota. Simán vált egyik pózból a következőbe." },
          { title: "A megosztott oldalak a linkjükről nyílnak meg", text: "A megosztott teljes oldalas nézetek és alkalmazások most bármelyik böngészőben megnyílnak a linkjükről, és kitöltik az egész oldalt." },
          { title: "A nézetek a helyükön maradnak", text: "Az a nézet, amely túl sok memóriát használ vagy vég nélkül naplósorokat ír, most egy világos üzenettel leáll vagy elcsendesedik, Stella pedig közben is gyors marad." },
        ],
      },
      ar: {
        title: "Stella أكثر ثباتًا، وصفحات يمكنك مشاركتها",
        summary: "علامة العمل في Stella لم تعد تومض، والعروض بصفحة كاملة التي تشاركها تُفتح من رابطها، والعرض الذي يتعطل لم يعد يستطيع إبطاء Stella.",
        highlights: [
          { title: "علامة عمل ثابتة", text: "علامة Stella التي تظهر أثناء عملها لم تعد تومض أو تختفي عندما تتغير حالتها، بل تنتقل بسلاسة من وضعية إلى التالية." },
          { title: "الصفحات المشتركة تُفتح من رابطها", text: "العروض والتطبيقات بصفحة كاملة التي تشاركها تُفتح الآن من رابطها في أي متصفح وتملأ الصفحة كلها." },
          { title: "العروض تلتزم حدودها", text: "العرض الذي يستهلك ذاكرة كبيرة أو يكتب سطور سجل بلا نهاية يتوقف الآن أو يهدأ مع رسالة واضحة، وتبقى Stella سريعة من حوله." },
        ],
      },
      hi: {
        title: "ज़्यादा स्थिर Stella, और शेयर करने लायक पेज",
        summary: "Stella का काम वाला निशान अब नहीं टिमटिमाता, आपके शेयर किए पूरे पेज वाले व्यू उनके लिंक से खुलते हैं, और गड़बड़ करने वाला व्यू Stella को धीमा नहीं कर सकता।",
        highlights: [
          { title: "स्थिर काम वाला निशान", text: "Stella के काम करते समय दिखने वाला निशान अब उसकी स्थिति बदलने पर न टिमटिमाता है न गायब होता है। वह एक मुद्रा से अगली मुद्रा में आराम से जाता है।" },
          { title: "शेयर किए पेज उनके लिंक से खुलते हैं", text: "आपके शेयर किए पूरे पेज वाले व्यू और ऐप अब किसी भी ब्राउज़र में उनके लिंक से खुलते हैं और पूरा पेज भर देते हैं।" },
          { title: "व्यू अपनी हद में रहते हैं", text: "जो व्यू बहुत ज़्यादा मेमोरी लेता है या बिना रुके लॉग लिखता रहता है, वह अब साफ़ संदेश के साथ रुक जाता है या शांत हो जाता है, और Stella उसके आसपास तेज़ बनी रहती है।" },
        ],
      },
      id: {
        title: "Stella yang lebih tenang, dan halaman yang bisa kamu bagikan",
        summary: "Tanda kerja Stella tidak lagi berkedip, tampilan halaman penuh yang kamu bagikan terbuka dari tautannya, dan tampilan yang bermasalah tidak bisa lagi membuat Stella lambat.",
        highlights: [
          { title: "Tanda kerja yang tenang", text: "Tanda Stella yang muncul saat ia bekerja tidak lagi berkedip atau hilang ketika statusnya berubah. Ia berpindah mulus dari satu pose ke pose berikutnya." },
          { title: "Halaman yang dibagikan terbuka dari tautannya", text: "Tampilan dan aplikasi halaman penuh yang kamu bagikan kini terbuka dari tautannya di browser mana pun dan memenuhi seluruh halaman." },
          { title: "Tampilan tahu batasnya", text: "Tampilan yang memakai terlalu banyak memori atau menulis baris log tanpa henti kini berhenti atau mereda dengan pesan yang jelas, dan Stella tetap cepat di sekitarnya." },
        ],
      },
      vi: {
        title: "Stella ổn định hơn, và những trang bạn có thể chia sẻ",
        summary: "Dấu hiệu làm việc của Stella không còn nhấp nháy, các chế độ xem toàn trang bạn chia sẻ mở được từ liên kết, và một chế độ xem gặp lỗi không thể làm Stella chậm đi.",
        highlights: [
          { title: "Dấu hiệu làm việc ổn định", text: "Dấu hiệu Stella hiện ra khi cô ấy làm việc không còn nhấp nháy hay biến mất khi trạng thái thay đổi. Nó chuyển mượt mà từ tư thế này sang tư thế tiếp theo." },
          { title: "Trang chia sẻ mở từ liên kết", text: "Các chế độ xem và ứng dụng toàn trang bạn chia sẻ giờ mở được từ liên kết trên mọi trình duyệt và lấp đầy cả trang." },
          { title: "Chế độ xem biết giới hạn", text: "Một chế độ xem dùng quá nhiều bộ nhớ hoặc ghi nhật ký không ngừng giờ sẽ dừng hoặc lắng xuống kèm thông báo rõ ràng, và Stella vẫn nhanh xung quanh nó." },
        ],
      },
      th: {
        title: "Stella ที่นิ่งขึ้น และหน้าที่คุณแชร์ได้",
        summary: "สัญลักษณ์ตอนทำงานของ Stella ไม่กะพริบอีกต่อไป มุมมองแบบเต็มหน้าที่คุณแชร์เปิดได้จากลิงก์ และมุมมองที่ทำงานผิดพลาดไม่ทำให้ Stella ช้าลงอีก",
        highlights: [
          { title: "สัญลักษณ์ตอนทำงานที่นิ่ง", text: "สัญลักษณ์ Stella ที่แสดงขณะเธอทำงานไม่กะพริบหรือหายไปเมื่อสถานะเปลี่ยนอีกต่อไป แต่เปลี่ยนจากท่าหนึ่งไปอีกท่าอย่างนุ่มนวล" },
          { title: "หน้าที่แชร์เปิดได้จากลิงก์", text: "มุมมองและแอปแบบเต็มหน้าที่คุณแชร์ ตอนนี้เปิดได้จากลิงก์ในทุกเบราว์เซอร์และเต็มทั้งหน้า" },
          { title: "มุมมองอยู่ในขอบเขตของตัวเอง", text: "มุมมองที่ใช้หน่วยความจำมากเกินไปหรือเขียนบันทึกไม่หยุด ตอนนี้จะหยุดหรือเงียบลงพร้อมข้อความที่ชัดเจน และ Stella ยังเร็วเหมือนเดิม" },
        ],
      },
      he: {
        title: "Stella יציבה יותר, ודפים שאפשר לשתף",
        summary: "סימן העבודה של Stella כבר לא מהבהב, תצוגות של עמוד מלא שאתה משתף נפתחות מהקישור שלהן, ותצוגה שמתנהגת לא טוב כבר לא יכולה להאט את Stella.",
        highlights: [
          { title: "סימן עבודה יציב", text: "הסימן של Stella שמופיע בזמן שהיא עובדת כבר לא מהבהב ולא נעלם כשהסטטוס שלה משתנה. הוא עובר בצורה חלקה מתנוחה אחת לבאה." },
          { title: "דפים משותפים נפתחים מהקישור שלהם", text: "תצוגות ואפליקציות של עמוד מלא שאתה משתף נפתחות עכשיו מהקישור שלהן בכל דפדפן וממלאות את כל הדף." },
          { title: "תצוגות נשארות בגבולות שלהן", text: "תצוגה שצורכת יותר מדי זיכרון או כותבת שורות יומן בלי סוף נעצרת עכשיו או נרגעת עם הודעה ברורה, ו-Stella נשארת מהירה סביבה." },
        ],
      },
    },
  },
  {
    date: "2026-12-09",
    release: 100,
    at: "2026-12-09T05:31:55.000Z",
    title: "Views drawn as full pages",
    summary: "The Views, Apps and reports Stella makes are now full pages with drawings and charts, and Stella draws them itself, so they open in a blink.",
    tags: ["New", "Improvements"],
    highlights: [
      { title: "Full pages, drawn by Stella", text: "Views, Apps and reports can now be whole pages with their own layout, drawings and charts. Stella draws them itself instead of starting a browser in the background, so they open almost at once and use less memory." },
      { title: "Your pages open faster", text: "Reports and web pages saved in your files open right inside Stella much faster, buttons and menus on them work, and they follow your light or dark look." },
    ],
    translations: {
      ar: {
        title: "عروض مرسومة كصفحات كاملة",
        summary: "العروض والتطبيقات والتقارير التي تصنعها Stella أصبحت صفحات كاملة فيها رسوم ومخططات، وStella ترسمها بنفسها، فتُفتح في لحظة.",
        highlights: [
          { title: "صفحات كاملة ترسمها Stella", text: "يمكن الآن أن تكون العروض والتطبيقات والتقارير صفحات كاملة بتخطيطها ورسومها ومخططاتها. ترسمها Stella بنفسها بدل تشغيل متصفح في الخلفية، فتُفتح فورًا تقريبًا وتستهلك ذاكرة أقل." },
          { title: "صفحاتك تُفتح أسرع", text: "التقارير وصفحات الويب المحفوظة في ملفاتك تُفتح داخل Stella أسرع بكثير، وتعمل أزرارها وقوائمها، وتتبع مظهرك الفاتح أو الداكن." },
        ],
      },
      cs: {
        title: "Zobrazení kreslená jako celé stránky",
        summary: "Zobrazení, aplikace a zprávy, které Stella vytváří, jsou teď celé stránky s kresbami a grafy a Stella je kreslí sama, takže se otevřou okamžitě.",
        highlights: [
          { title: "Celé stránky, které kreslí Stella", text: "Zobrazení, aplikace a zprávy teď mohou být celé stránky s vlastním rozvržením, kresbami a grafy. Stella je kreslí sama, místo aby na pozadí spouštěla prohlížeč, takže se otevřou téměř hned a spotřebují méně paměti." },
          { title: "Vaše stránky se otevírají rychleji", text: "Zprávy a webové stránky uložené ve vašich souborech se otevírají přímo ve Stelle mnohem rychleji, jejich tlačítka a nabídky fungují a řídí se vaším světlým nebo tmavým vzhledem." },
        ],
      },
      da: {
        title: "Visninger tegnet som hele sider",
        summary: "De visninger, apps og rapporter Stella laver, er nu hele sider med tegninger og diagrammer, og Stella tegner dem selv, så de åbner på et øjeblik.",
        highlights: [
          { title: "Hele sider, tegnet af Stella", text: "Visninger, apps og rapporter kan nu være hele sider med deres eget layout, tegninger og diagrammer. Stella tegner dem selv i stedet for at starte en browser i baggrunden, så de åbner næsten med det samme og bruger mindre hukommelse." },
          { title: "Dine sider åbner hurtigere", text: "Rapporter og websider gemt i dine filer åbner meget hurtigere direkte i Stella, knapper og menuer på dem virker, og de følger dit lyse eller mørke udseende." },
        ],
      },
      de: {
        title: "Ansichten als ganze Seiten gezeichnet",
        summary: "Die Ansichten, Apps und Berichte, die Stella erstellt, sind jetzt ganze Seiten mit Zeichnungen und Diagrammen, und Stella zeichnet sie selbst, sodass sie im Nu öffnen.",
        highlights: [
          { title: "Ganze Seiten, von Stella gezeichnet", text: "Ansichten, Apps und Berichte können jetzt ganze Seiten mit eigenem Layout, Zeichnungen und Diagrammen sein. Stella zeichnet sie selbst, statt im Hintergrund einen Browser zu starten, sodass sie fast sofort öffnen und weniger Speicher brauchen." },
          { title: "Deine Seiten öffnen schneller", text: "Berichte und Webseiten in deinen Dateien öffnen direkt in Stella viel schneller, ihre Schaltflächen und Menüs funktionieren, und sie folgen deinem hellen oder dunklen Erscheinungsbild." },
        ],
      },
      el: {
        title: "Προβολές σχεδιασμένες ως ολόκληρες σελίδες",
        summary: "Οι προβολές, οι εφαρμογές και οι αναφορές που φτιάχνει η Stella είναι πλέον ολόκληρες σελίδες με σχέδια και γραφήματα, και η Stella τις σχεδιάζει μόνη της, οπότε ανοίγουν αμέσως.",
        highlights: [
          { title: "Ολόκληρες σελίδες από τη Stella", text: "Οι προβολές, οι εφαρμογές και οι αναφορές μπορούν πλέον να είναι ολόκληρες σελίδες με δική τους διάταξη, σχέδια και γραφήματα. Η Stella τις σχεδιάζει μόνη της αντί να ανοίγει πρόγραμμα περιήγησης στο παρασκήνιο, έτσι ανοίγουν σχεδόν αμέσως και χρησιμοποιούν λιγότερη μνήμη." },
          { title: "Οι σελίδες σας ανοίγουν γρηγορότερα", text: "Οι αναφορές και οι ιστοσελίδες στα αρχεία σας ανοίγουν μέσα στη Stella πολύ γρηγορότερα, τα κουμπιά και τα μενού τους λειτουργούν και ακολουθούν τη φωτεινή ή σκοτεινή εμφάνισή σας." },
        ],
      },
      es: {
        title: "Vistas dibujadas como páginas completas",
        summary: "Las vistas, apps e informes que crea Stella ahora son páginas completas con dibujos y gráficos, y Stella las dibuja ella misma, así que se abren al instante.",
        highlights: [
          { title: "Páginas completas, dibujadas por Stella", text: "Las vistas, apps e informes ahora pueden ser páginas completas con su propio diseño, dibujos y gráficos. Stella las dibuja ella misma en lugar de abrir un navegador en segundo plano, así que se abren casi al momento y usan menos memoria." },
          { title: "Tus páginas se abren más rápido", text: "Los informes y páginas web guardados en tus archivos se abren dentro de Stella mucho más rápido, sus botones y menús funcionan y siguen tu aspecto claro u oscuro." },
        ],
      },
      fi: {
        title: "Näkymät piirrettyinä kokonaisina sivuina",
        summary: "Stellan tekemät näkymät, sovellukset ja raportit ovat nyt kokonaisia sivuja piirroksineen ja kaavioineen, ja Stella piirtää ne itse, joten ne aukeavat hetkessä.",
        highlights: [
          { title: "Kokonaisia sivuja, Stellan piirtämiä", text: "Näkymät, sovellukset ja raportit voivat nyt olla kokonaisia sivuja omalla asettelullaan, piirroksillaan ja kaavioillaan. Stella piirtää ne itse sen sijaan, että käynnistäisi selaimen taustalla, joten ne aukeavat lähes heti ja vievät vähemmän muistia." },
          { title: "Sivusi aukeavat nopeammin", text: "Tiedostoihisi tallennetut raportit ja verkkosivut aukeavat suoraan Stellassa paljon nopeammin, niiden painikkeet ja valikot toimivat, ja ne seuraavat vaaleaa tai tummaa ulkoasuasi." },
        ],
      },
      fr: {
        title: "Des vues dessinées comme des pages entières",
        summary: "Les vues, apps et rapports que crée Stella sont désormais des pages entières avec dessins et graphiques, et Stella les dessine elle-même : ils s'ouvrent en un clin d'œil.",
        highlights: [
          { title: "Des pages entières, dessinées par Stella", text: "Les vues, apps et rapports peuvent maintenant être des pages entières avec leur propre mise en page, leurs dessins et leurs graphiques. Stella les dessine elle-même au lieu de lancer un navigateur en arrière-plan : ils s'ouvrent presque aussitôt et utilisent moins de mémoire." },
          { title: "Vos pages s'ouvrent plus vite", text: "Les rapports et pages web enregistrés dans vos fichiers s'ouvrent directement dans Stella bien plus vite, leurs boutons et menus fonctionnent, et ils suivent votre apparence claire ou sombre." },
        ],
      },
      he: {
        title: "תצוגות שמצוירות כדפים מלאים",
        summary: "התצוגות, האפליקציות והדוחות ש-Stella יוצרת הם עכשיו דפים מלאים עם ציורים ותרשימים, ו-Stella מציירת אותם בעצמה, כך שהם נפתחים ברגע.",
        highlights: [
          { title: "דפים מלאים ש-Stella מציירת", text: "תצוגות, אפליקציות ודוחות יכולים עכשיו להיות דפים מלאים עם פריסה, ציורים ותרשימים משלהם. Stella מציירת אותם בעצמה במקום להפעיל דפדפן ברקע, כך שהם נפתחים כמעט מיד וצורכים פחות זיכרון." },
          { title: "הדפים שלך נפתחים מהר יותר", text: "דוחות ודפי אינטרנט ששמורים בקבצים שלך נפתחים בתוך Stella הרבה יותר מהר, הכפתורים והתפריטים שבהם עובדים, והם מתאימים את עצמם למראה הבהיר או הכהה שלך." },
        ],
      },
      hi: {
        title: "पूरे पेज के रूप में बने व्यू",
        summary: "Stella जो व्यू, ऐप और रिपोर्ट बनाती है, वे अब चित्रों और चार्ट वाले पूरे पेज हैं, और Stella उन्हें खुद बनाती है, इसलिए वे पल भर में खुलते हैं।",
        highlights: [
          { title: "पूरे पेज, Stella के बनाए हुए", text: "व्यू, ऐप और रिपोर्ट अब अपने लेआउट, चित्रों और चार्ट वाले पूरे पेज हो सकते हैं। Stella उन्हें बैकग्राउंड में ब्राउज़र चलाने के बजाय खुद बनाती है, इसलिए वे लगभग तुरंत खुलते हैं और कम मेमोरी लेते हैं।" },
          { title: "आपके पेज तेज़ी से खुलते हैं", text: "आपकी फ़ाइलों में सेव रिपोर्ट और वेब पेज Stella के अंदर ही बहुत तेज़ी से खुलते हैं, उनके बटन और मेनू काम करते हैं, और वे आपके लाइट या डार्क रूप के हिसाब से दिखते हैं।" },
        ],
      },
      hu: {
        title: "Teljes oldalként rajzolt nézetek",
        summary: "A Stella által készített nézetek, alkalmazások és jelentések mostantól rajzokkal és diagramokkal teli teljes oldalak, és a Stella maga rajzolja őket, így egy pillanat alatt megnyílnak.",
        highlights: [
          { title: "Teljes oldalak, a Stella rajzolja", text: "A nézetek, alkalmazások és jelentések mostantól saját elrendezésű, rajzokat és diagramokat tartalmazó teljes oldalak is lehetnek. A Stella maga rajzolja meg őket ahelyett, hogy a háttérben böngészőt indítana, így szinte azonnal megnyílnak, és kevesebb memóriát használnak." },
          { title: "Az oldalaid gyorsabban nyílnak meg", text: "A fájljaid között mentett jelentések és weboldalak sokkal gyorsabban nyílnak meg közvetlenül a Stellában, a gombjaik és menüik működnek, és követik a világos vagy sötét megjelenésedet." },
        ],
      },
      id: {
        title: "Tampilan yang digambar sebagai halaman penuh",
        summary: "Tampilan, aplikasi, dan laporan yang dibuat Stella kini berupa halaman penuh dengan gambar dan grafik, dan Stella menggambarnya sendiri, jadi terbuka dalam sekejap.",
        highlights: [
          { title: "Halaman penuh, digambar oleh Stella", text: "Tampilan, aplikasi, dan laporan kini bisa berupa halaman penuh dengan tata letak, gambar, dan grafiknya sendiri. Stella menggambarnya sendiri alih-alih menjalankan browser di latar belakang, jadi terbuka hampir seketika dan memakai lebih sedikit memori." },
          { title: "Halamanmu terbuka lebih cepat", text: "Laporan dan halaman web yang tersimpan di filemu terbuka langsung di Stella jauh lebih cepat, tombol dan menunya berfungsi, dan mengikuti tampilan terang atau gelapmu." },
        ],
      },
      it: {
        title: "Viste disegnate come pagine intere",
        summary: "Le viste, le app e i report che Stella crea ora sono pagine intere con disegni e grafici, e Stella li disegna da sé, così si aprono in un attimo.",
        highlights: [
          { title: "Pagine intere, disegnate da Stella", text: "Viste, app e report ora possono essere pagine intere con impaginazione, disegni e grafici propri. Stella li disegna da sé invece di avviare un browser in background, così si aprono quasi subito e usano meno memoria." },
          { title: "Le tue pagine si aprono più in fretta", text: "I report e le pagine web salvati nei tuoi file si aprono direttamente in Stella molto più in fretta, i loro pulsanti e menu funzionano e seguono il tuo aspetto chiaro o scuro." },
        ],
      },
      ja: {
        title: "ページ全体として描かれるビュー",
        summary: "Stella が作るビュー、アプリ、レポートは、図やグラフを含むページ全体になり、Stella が自分で描くので一瞬で開きます。",
        highlights: [
          { title: "Stella が描くページ全体", text: "ビュー、アプリ、レポートを、独自のレイアウトや図、グラフを持つページ全体として作れるようになりました。裏でブラウザを起動せずに Stella が自分で描くので、ほぼ瞬時に開き、メモリも少なくて済みます。" },
          { title: "ページがより速く開く", text: "ファイルに保存したレポートやウェブページが Stella の中でずっと速く開き、ボタンやメニューも動き、ライト/ダークの見た目に合わせて表示されます。" },
        ],
      },
      ko: {
        title: "전체 페이지로 그려지는 뷰",
        summary: "Stella가 만드는 뷰, 앱, 보고서가 이제 그림과 차트가 담긴 전체 페이지가 되었고, Stella가 직접 그려서 순식간에 열립니다.",
        highlights: [
          { title: "Stella가 그리는 전체 페이지", text: "뷰, 앱, 보고서를 이제 자체 레이아웃과 그림, 차트를 갖춘 전체 페이지로 만들 수 있습니다. 백그라운드에서 브라우저를 띄우는 대신 Stella가 직접 그리기 때문에 거의 바로 열리고 메모리도 덜 씁니다." },
          { title: "페이지가 더 빨리 열립니다", text: "파일에 저장된 보고서와 웹 페이지가 Stella 안에서 훨씬 빨리 열리고, 버튼과 메뉴가 작동하며, 라이트 또는 다크 모양을 따릅니다." },
        ],
      },
      nb: {
        title: "Visninger tegnet som hele sider",
        summary: "Visningene, appene og rapportene Stella lager, er nå hele sider med tegninger og diagrammer, og Stella tegner dem selv, så de åpnes på et øyeblikk.",
        highlights: [
          { title: "Hele sider, tegnet av Stella", text: "Visninger, apper og rapporter kan nå være hele sider med egen layout, tegninger og diagrammer. Stella tegner dem selv i stedet for å starte en nettleser i bakgrunnen, så de åpnes nesten med en gang og bruker mindre minne." },
          { title: "Sidene dine åpnes raskere", text: "Rapporter og nettsider som er lagret i filene dine, åpnes mye raskere rett i Stella, knappene og menyene på dem virker, og de følger det lyse eller mørke utseendet ditt." },
        ],
      },
      nl: {
        title: "Weergaven getekend als hele pagina's",
        summary: "De weergaven, apps en rapporten die Stella maakt, zijn nu hele pagina's met tekeningen en grafieken, en Stella tekent ze zelf, dus ze openen in een oogwenk.",
        highlights: [
          { title: "Hele pagina's, getekend door Stella", text: "Weergaven, apps en rapporten kunnen nu hele pagina's zijn met hun eigen opmaak, tekeningen en grafieken. Stella tekent ze zelf in plaats van op de achtergrond een browser te starten, dus ze openen bijna meteen en gebruiken minder geheugen." },
          { title: "Je pagina's openen sneller", text: "Rapporten en webpagina's in je bestanden openen veel sneller direct in Stella, hun knoppen en menu's werken en ze volgen je lichte of donkere weergave." },
        ],
      },
      pl: {
        title: "Widoki rysowane jako całe strony",
        summary: "Widoki, aplikacje i raporty, które tworzy Stella, są teraz całymi stronami z rysunkami i wykresami, a Stella rysuje je sama, więc otwierają się w mgnieniu oka.",
        highlights: [
          { title: "Całe strony rysowane przez Stellę", text: "Widoki, aplikacje i raporty mogą teraz być całymi stronami z własnym układem, rysunkami i wykresami. Stella rysuje je sama, zamiast uruchamiać przeglądarkę w tle, więc otwierają się niemal od razu i zużywają mniej pamięci." },
          { title: "Twoje strony otwierają się szybciej", text: "Raporty i strony internetowe zapisane w Twoich plikach otwierają się bezpośrednio w Stelli znacznie szybciej, ich przyciski i menu działają, a wygląd dopasowuje się do jasnego lub ciemnego motywu." },
        ],
      },
      pt: {
        title: "Visualizações desenhadas como páginas inteiras",
        summary: "As visualizações, apps e relatórios que a Stella cria agora são páginas inteiras com desenhos e gráficos, e a Stella as desenha sozinha, então abrem num instante.",
        highlights: [
          { title: "Páginas inteiras, desenhadas pela Stella", text: "Visualizações, apps e relatórios agora podem ser páginas inteiras com layout, desenhos e gráficos próprios. A Stella as desenha sozinha em vez de abrir um navegador em segundo plano, então abrem quase na hora e usam menos memória." },
          { title: "Suas páginas abrem mais rápido", text: "Relatórios e páginas da web salvos nos seus arquivos abrem dentro da Stella muito mais rápido, seus botões e menus funcionam e seguem sua aparência clara ou escura." },
        ],
      },
      ro: {
        title: "Vizualizări desenate ca pagini întregi",
        summary: "Vizualizările, aplicațiile și rapoartele pe care le face Stella sunt acum pagini întregi cu desene și grafice, iar Stella le desenează singură, așa că se deschid într-o clipă.",
        highlights: [
          { title: "Pagini întregi, desenate de Stella", text: "Vizualizările, aplicațiile și rapoartele pot fi acum pagini întregi cu aspect, desene și grafice proprii. Stella le desenează singură în loc să pornească un browser în fundal, așa că se deschid aproape imediat și folosesc mai puțină memorie." },
          { title: "Paginile tale se deschid mai repede", text: "Rapoartele și paginile web salvate în fișierele tale se deschid direct în Stella mult mai repede, butoanele și meniurile lor funcționează și urmează aspectul tău luminos sau întunecat." },
        ],
      },
      ru: {
        title: "Виды, нарисованные как целые страницы",
        summary: "Виды, приложения и отчёты, которые создаёт Stella, теперь — целые страницы с рисунками и графиками, и Stella рисует их сама, поэтому они открываются мгновенно.",
        highlights: [
          { title: "Целые страницы, нарисованные Stella", text: "Виды, приложения и отчёты теперь могут быть целыми страницами со своей вёрсткой, рисунками и графиками. Stella рисует их сама, а не запускает браузер в фоне, поэтому они открываются почти сразу и занимают меньше памяти." },
          { title: "Ваши страницы открываются быстрее", text: "Отчёты и веб-страницы, сохранённые в ваших файлах, открываются прямо в Stella гораздо быстрее, их кнопки и меню работают, а оформление следует светлой или тёмной теме." },
        ],
      },
      sv: {
        title: "Vyer ritade som hela sidor",
        summary: "Vyerna, apparna och rapporterna Stella gör är nu hela sidor med teckningar och diagram, och Stella ritar dem själv, så de öppnas på ett ögonblick.",
        highlights: [
          { title: "Hela sidor, ritade av Stella", text: "Vyer, appar och rapporter kan nu vara hela sidor med egen layout, teckningar och diagram. Stella ritar dem själv i stället för att starta en webbläsare i bakgrunden, så de öppnas nästan direkt och använder mindre minne." },
          { title: "Dina sidor öppnas snabbare", text: "Rapporter och webbsidor som sparats i dina filer öppnas mycket snabbare direkt i Stella, deras knappar och menyer fungerar och de följer ditt ljusa eller mörka utseende." },
        ],
      },
      th: {
        title: "มุมมองที่วาดเป็นหน้าเต็ม",
        summary: "มุมมอง แอป และรายงานที่ Stella สร้างตอนนี้เป็นหน้าเต็มที่มีภาพวาดและกราฟ และ Stella วาดเองทั้งหมด จึงเปิดได้ในพริบตา",
        highlights: [
          { title: "หน้าเต็มที่ Stella วาดเอง", text: "มุมมอง แอป และรายงานตอนนี้เป็นหน้าเต็มที่มีเลย์เอาต์ ภาพวาด และกราฟของตัวเองได้ Stella วาดเองแทนการเปิดเบราว์เซอร์อยู่เบื้องหลัง จึงเปิดได้แทบทันทีและใช้หน่วยความจำน้อยลง" },
          { title: "หน้าของคุณเปิดเร็วขึ้น", text: "รายงานและหน้าเว็บที่บันทึกไว้ในไฟล์ของคุณเปิดใน Stella ได้เร็วขึ้นมาก ปุ่มและเมนูบนหน้าใช้งานได้ และแสดงตามธีมสว่างหรือมืดของคุณ" },
        ],
      },
      tr: {
        title: "Tam sayfa olarak çizilen görünümler",
        summary: "Stella'nın hazırladığı görünümler, uygulamalar ve raporlar artık çizimler ve grafikler içeren tam sayfalar ve Stella bunları kendisi çiziyor, böylece göz açıp kapayıncaya kadar açılıyorlar.",
        highlights: [
          { title: "Stella'nın çizdiği tam sayfalar", text: "Görünümler, uygulamalar ve raporlar artık kendi düzeni, çizimleri ve grafikleri olan tam sayfalar olabilir. Stella arka planda bir tarayıcı başlatmak yerine bunları kendisi çizer; böylece neredeyse anında açılır ve daha az bellek kullanırlar." },
          { title: "Sayfaların daha hızlı açılıyor", text: "Dosyalarında kayıtlı raporlar ve web sayfaları doğrudan Stella'da çok daha hızlı açılır, düğmeleri ve menüleri çalışır ve açık ya da koyu görünümüne uyar." },
        ],
      },
      vi: {
        title: "Chế độ xem được vẽ thành trang đầy đủ",
        summary: "Các chế độ xem, ứng dụng và báo cáo Stella tạo giờ là những trang đầy đủ với hình vẽ và biểu đồ, và Stella tự vẽ chúng nên chúng mở ra trong nháy mắt.",
        highlights: [
          { title: "Trang đầy đủ do Stella vẽ", text: "Chế độ xem, ứng dụng và báo cáo giờ có thể là những trang đầy đủ với bố cục, hình vẽ và biểu đồ riêng. Stella tự vẽ chúng thay vì chạy trình duyệt ở chế độ nền, nên chúng mở gần như ngay lập tức và dùng ít bộ nhớ hơn." },
          { title: "Trang của bạn mở nhanh hơn", text: "Báo cáo và trang web lưu trong tệp của bạn mở ngay trong Stella nhanh hơn nhiều, các nút và menu trên đó hoạt động, và chúng theo giao diện sáng hoặc tối của bạn." },
        ],
      },
      "zh-Hans": {
        title: "以整页绘制的视图",
        summary: "Stella 制作的视图、应用和报告现在是带有图画和图表的完整页面，而且由 Stella 亲自绘制，一眨眼就能打开。",
        highlights: [
          { title: "由 Stella 绘制的完整页面", text: "视图、应用和报告现在可以是拥有自己布局、图画和图表的完整页面。Stella 亲自绘制它们，而不是在后台启动浏览器，所以几乎瞬间打开，占用的内存也更少。" },
          { title: "你的页面打开得更快", text: "保存在你文件里的报告和网页在 Stella 中打开得快得多，上面的按钮和菜单都能用，并跟随你的浅色或深色外观。" },
        ],
      },
      "zh-Hant": {
        title: "以整頁繪製的檢視",
        summary: "Stella 製作的檢視、App 和報告現在是帶有圖畫和圖表的完整頁面，而且由 Stella 親自繪製，一眨眼就能開啟。",
        highlights: [
          { title: "由 Stella 繪製的完整頁面", text: "檢視、App 和報告現在可以是擁有自己版面、圖畫和圖表的完整頁面。Stella 親自繪製它們，而不是在背景啟動瀏覽器，所以幾乎瞬間開啟，佔用的記憶體也更少。" },
          { title: "你的頁面開得更快", text: "儲存在你檔案裡的報告和網頁在 Stella 中開啟得快得多，上面的按鈕和選單都能用，並跟隨你的淺色或深色外觀。" },
        ],
      },
    },
  },  {
    date: "2026-12-08",
    release: 99,
    at: "2026-12-08T19:05:58.000Z",
    title: "Answers you can see and tap",
    summary: "Stella draws charts, tables and buttons right inside its answers when that helps, and updates no longer get stuck.",
    tags: ["New", "Fixes"],
    highlights: [
      { title: "Drawn right in the answer", text: "When a chart, a table or a few buttons say it better than words, Stella puts them right in its reply. Replies with tables or drawings use the full width of the chat, and small ones stay compact." },
      { title: "Updates don't get stuck", text: "If Stella was closed at the wrong moment while updating, it could stop seeing new versions. It now cleans that up by itself and closes more gently." },
    ],
    translations: {
      ar: {
        title: "إجابات تراها وتنقر عليها",
        summary: "ترسم Stella الرسوم البيانية والجداول والأزرار داخل إجاباتها مباشرةً عندما يفيد ذلك، ولم تعد التحديثات تتعطل.",
        highlights: [
          { title: "مرسومة داخل الإجابة", text: "عندما يعبّر رسم بياني أو جدول أو بضعة أزرار أفضل من الكلمات، تضعها Stella داخل ردّها مباشرةً. الردود التي فيها جداول أو رسوم تستخدم عرض الدردشة كاملًا، والصغيرة تبقى مدمجة." },
          { title: "التحديثات لا تتعطل", text: "إذا أُغلقت Stella في لحظة غير مناسبة أثناء التحديث، كانت قد تتوقف عن رؤية الإصدارات الجديدة. الآن تصلح ذلك بنفسها وتُغلق بلطف أكبر." },
        ],
      },
      cs: {
        title: "Odpovědi, které uvidíte a můžete klepnout",
        summary: "Stella kreslí grafy, tabulky a tlačítka přímo do odpovědí, když to pomůže, a aktualizace se už nezasekávají.",
        highlights: [
          { title: "Nakreslené přímo v odpovědi", text: "Když graf, tabulka nebo pár tlačítek řeknou víc než slova, Stella je dá přímo do odpovědi. Odpovědi s tabulkami nebo kresbami využijí celou šířku chatu a ty malé zůstanou kompaktní." },
          { title: "Aktualizace se nezaseknou", text: "Když se Stella zavřela v nevhodnou chvíli během aktualizace, mohla přestat vidět nové verze. Teď si to uklidí sama a zavírá se šetrněji." },
        ],
      },
      da: {
        title: "Svar du kan se og trykke på",
        summary: "Stella tegner diagrammer, tabeller og knapper direkte i sine svar, når det hjælper, og opdateringer går ikke længere i stå.",
        highlights: [
          { title: "Tegnet direkte i svaret", text: "Når et diagram, en tabel eller et par knapper siger det bedre end ord, sætter Stella dem direkte i svaret. Svar med tabeller eller tegninger bruger hele chattens bredde, og små forbliver kompakte." },
          { title: "Opdateringer går ikke i stå", text: "Hvis Stella blev lukket på et uheldigt tidspunkt under en opdatering, kunne den holde op med at se nye versioner. Nu rydder den selv op og lukker mere skånsomt." },
        ],
      },
      de: {
        title: "Antworten zum Ansehen und Antippen",
        summary: "Stella zeichnet Diagramme, Tabellen und Schaltflächen direkt in ihre Antworten, wenn das hilft, und Updates bleiben nicht mehr hängen.",
        highlights: [
          { title: "Direkt in der Antwort gezeichnet", text: "Wenn ein Diagramm, eine Tabelle oder ein paar Schaltflächen mehr sagen als Worte, setzt Stella sie direkt in die Antwort. Antworten mit Tabellen oder Zeichnungen nutzen die volle Breite des Chats, kleine bleiben kompakt." },
          { title: "Updates bleiben nicht hängen", text: "Wurde Stella während eines Updates im falschen Moment geschlossen, konnte sie neue Versionen nicht mehr sehen. Jetzt räumt sie das selbst auf und beendet sich schonender." },
        ],
      },
      el: {
        title: "Απαντήσεις που βλέπετε και πατάτε",
        summary: "Η Stella σχεδιάζει γραφήματα, πίνακες και κουμπιά μέσα στις απαντήσεις της όταν βοηθά, και οι ενημερώσεις δεν κολλάνε πια.",
        highlights: [
          { title: "Σχεδιασμένα μέσα στην απάντηση", text: "Όταν ένα γράφημα, ένας πίνακας ή λίγα κουμπιά τα λένε καλύτερα από λέξεις, η Stella τα βάζει κατευθείαν στην απάντησή της. Οι απαντήσεις με πίνακες ή σχέδια πιάνουν όλο το πλάτος της συνομιλίας, ενώ οι μικρές μένουν συμπαγείς." },
          { title: "Οι ενημερώσεις δεν κολλάνε", text: "Αν η Stella έκλεινε τη λάθος στιγμή κατά την ενημέρωση, μπορούσε να σταματήσει να βλέπει νέες εκδόσεις. Τώρα το διορθώνει μόνη της και κλείνει πιο ομαλά." },
        ],
      },
      es: {
        title: "Respuestas que puedes ver y tocar",
        summary: "Stella dibuja gráficos, tablas y botones dentro de sus respuestas cuando ayuda, y las actualizaciones ya no se atascan.",
        highlights: [
          { title: "Dibujado en la respuesta", text: "Cuando un gráfico, una tabla o unos botones lo dicen mejor que las palabras, Stella los pone directamente en su respuesta. Las respuestas con tablas o dibujos usan todo el ancho del chat, y las pequeñas siguen compactas." },
          { title: "Las actualizaciones no se atascan", text: "Si Stella se cerraba en mal momento durante una actualización, podía dejar de ver versiones nuevas. Ahora lo arregla sola y se cierra con más cuidado." },
        ],
      },
      fi: {
        title: "Vastauksia, joita voi katsoa ja napauttaa",
        summary: "Stella piirtää kaaviot, taulukot ja painikkeet suoraan vastauksiinsa, kun siitä on apua, eivätkä päivitykset enää jää jumiin.",
        highlights: [
          { title: "Piirretty suoraan vastaukseen", text: "Kun kaavio, taulukko tai pari painiketta kertoo asian sanoja paremmin, Stella laittaa ne suoraan vastaukseensa. Taulukoita tai piirroksia sisältävät vastaukset käyttävät koko keskustelun leveyden, ja pienet pysyvät tiiviinä." },
          { title: "Päivitykset eivät jää jumiin", text: "Jos Stella suljettiin väärällä hetkellä päivityksen aikana, se saattoi lakata näkemästä uusia versioita. Nyt se korjaa sen itse ja sulkeutuu hellävaraisemmin." },
        ],
      },
      fr: {
        title: "Des réponses à voir et à toucher",
        summary: "Stella dessine des graphiques, des tableaux et des boutons directement dans ses réponses quand c'est utile, et les mises à jour ne restent plus bloquées.",
        highlights: [
          { title: "Dessiné dans la réponse", text: "Quand un graphique, un tableau ou quelques boutons en disent plus que des mots, Stella les place directement dans sa réponse. Les réponses avec des tableaux ou des dessins prennent toute la largeur du chat, les petites restent compactes." },
          { title: "Les mises à jour ne bloquent plus", text: "Si Stella était fermée au mauvais moment pendant une mise à jour, elle pouvait ne plus voir les nouvelles versions. Elle règle désormais cela toute seule et se ferme plus en douceur." },
        ],
      },
      he: {
        title: "תשובות שאפשר לראות וללחוץ עליהן",
        summary: "Stella מציירת תרשימים, טבלאות וכפתורים בתוך התשובות שלה כשזה עוזר, ועדכונים כבר לא נתקעים.",
        highlights: [
          { title: "מצויר בתוך התשובה", text: "כשתרשים, טבלה או כמה כפתורים אומרים את זה טוב יותר ממילים, Stella שמה אותם ישירות בתשובה. תשובות עם טבלאות או ציורים משתמשות בכל רוחב הצ'אט, וקטנות נשארות קומפקטיות." },
          { title: "עדכונים לא נתקעים", text: "אם Stella נסגרה ברגע הלא נכון במהלך עדכון, היא עלולה הייתה להפסיק לראות גרסאות חדשות. עכשיו היא מסדרת את זה בעצמה ונסגרת בעדינות רבה יותר." },
        ],
      },
      hi: {
        title: "जवाब जिन्हें आप देख और टैप कर सकें",
        summary: "जब मदद मिले, Stella अपने जवाबों में ही चार्ट, टेबल और बटन बनाती है, और अपडेट अब अटकते नहीं।",
        highlights: [
          { title: "जवाब के अंदर ही बना हुआ", text: "जब कोई चार्ट, टेबल या कुछ बटन शब्दों से बेहतर बात कहें, तो Stella उन्हें सीधे अपने जवाब में रखती है। टेबल या ड्रॉइंग वाले जवाब चैट की पूरी चौड़ाई लेते हैं, और छोटे जवाब छोटे ही रहते हैं।" },
          { title: "अपडेट अटकते नहीं", text: "अगर अपडेट के दौरान Stella गलत समय पर बंद हो जाती, तो उसे नए वर्शन दिखना बंद हो सकते थे। अब वह इसे खुद ठीक कर लेती है और ज़्यादा आराम से बंद होती है।" },
        ],
      },
      hu: {
        title: "Válaszok, amiket láthatsz és megérinthetsz",
        summary: "Stella diagramokat, táblázatokat és gombokat rajzol közvetlenül a válaszaiba, ha az segít, és a frissítések már nem akadnak el.",
        highlights: [
          { title: "Rajzolva a válaszban", text: "Ha egy diagram, egy táblázat vagy néhány gomb jobban elmondja, mint a szavak, Stella közvetlenül a válaszába teszi őket. A táblázatos vagy rajzos válaszok a csevegés teljes szélességét használják, a kicsik kompaktak maradnak." },
          { title: "A frissítések nem akadnak el", text: "Ha Stellát frissítés közben rossz pillanatban zárták be, előfordulhatott, hogy nem látta többé az új verziókat. Most ezt magától rendbe hozza, és kíméletesebben zár be." },
        ],
      },
      id: {
        title: "Jawaban yang bisa dilihat dan diketuk",
        summary: "Stella menggambar grafik, tabel, dan tombol langsung di dalam jawabannya bila membantu, dan pembaruan tidak lagi macet.",
        highlights: [
          { title: "Digambar langsung di jawaban", text: "Saat grafik, tabel, atau beberapa tombol menjelaskan lebih baik daripada kata-kata, Stella menaruhnya langsung di balasannya. Balasan dengan tabel atau gambar memakai seluruh lebar obrolan, dan yang kecil tetap ringkas." },
          { title: "Pembaruan tidak macet", text: "Jika Stella ditutup di saat yang salah ketika memperbarui, Stella bisa berhenti melihat versi baru. Kini Stella membereskannya sendiri dan menutup dengan lebih halus." },
        ],
      },
      it: {
        title: "Risposte da vedere e toccare",
        summary: "Stella disegna grafici, tabelle e pulsanti direttamente nelle risposte quando serve, e gli aggiornamenti non si bloccano più.",
        highlights: [
          { title: "Disegnato nella risposta", text: "Quando un grafico, una tabella o qualche pulsante dicono più delle parole, Stella li mette direttamente nella risposta. Le risposte con tabelle o disegni usano tutta la larghezza della chat, quelle piccole restano compatte." },
          { title: "Gli aggiornamenti non si bloccano", text: "Se Stella veniva chiusa nel momento sbagliato durante un aggiornamento, poteva smettere di vedere le nuove versioni. Ora risolve da sola e si chiude in modo più delicato." },
        ],
      },
      ja: {
        title: "見て、タップできる回答",
        summary: "役に立つときは、Stella が回答の中にグラフや表、ボタンを直接描きます。アップデートが止まることもなくなりました。",
        highlights: [
          { title: "回答の中に描く", text: "言葉よりグラフや表、いくつかのボタンのほうが伝わるときは、Stella がそれを回答の中に直接置きます。表や図を含む回答はチャットの幅いっぱいに、小さなものはコンパクトに表示されます。" },
          { title: "アップデートが止まらない", text: "アップデート中に悪いタイミングで Stella を閉じると、新しいバージョンが見えなくなることがありました。今は自分で直し、より穏やかに終了します。" },
        ],
      },
      ko: {
        title: "보고 탭할 수 있는 답변",
        summary: "도움이 될 때 Stella가 답변 안에 차트, 표, 버튼을 바로 그리고, 업데이트도 더 이상 멈추지 않습니다.",
        highlights: [
          { title: "답변 안에 바로 그리기", text: "차트나 표, 버튼 몇 개가 말보다 잘 전달될 때 Stella는 그것을 답변 안에 바로 넣습니다. 표나 그림이 있는 답변은 채팅 너비를 모두 쓰고, 작은 것은 아담하게 유지됩니다." },
          { title: "업데이트가 멈추지 않음", text: "업데이트 중 좋지 않은 순간에 Stella가 닫히면 새 버전을 보지 못하게 될 수 있었습니다. 이제 스스로 정리하고 더 부드럽게 종료합니다." },
        ],
      },
      nb: {
        title: "Svar du kan se og trykke på",
        summary: "Stella tegner diagrammer, tabeller og knapper rett i svarene sine når det hjelper, og oppdateringer setter seg ikke lenger fast.",
        highlights: [
          { title: "Tegnet rett i svaret", text: "Når et diagram, en tabell eller noen knapper sier det bedre enn ord, legger Stella dem rett i svaret. Svar med tabeller eller tegninger bruker hele bredden av chatten, og små holder seg kompakte." },
          { title: "Oppdateringer setter seg ikke fast", text: "Hvis Stella ble lukket i et uheldig øyeblikk under en oppdatering, kunne den slutte å se nye versjoner. Nå rydder den opp selv og lukkes mer skånsomt." },
        ],
      },
      nl: {
        title: "Antwoorden om te zien en aan te tikken",
        summary: "Stella tekent grafieken, tabellen en knoppen direct in haar antwoorden als dat helpt, en updates blijven niet meer hangen.",
        highlights: [
          { title: "Getekend in het antwoord", text: "Als een grafiek, een tabel of een paar knoppen het beter zeggen dan woorden, zet Stella ze direct in haar antwoord. Antwoorden met tabellen of tekeningen gebruiken de volle breedte van de chat, kleine blijven compact." },
          { title: "Updates blijven niet hangen", text: "Werd Stella op een ongelukkig moment tijdens een update gesloten, dan kon ze nieuwe versies niet meer zien. Nu ruimt ze dat zelf op en sluit ze rustiger af." },
        ],
      },
      pl: {
        title: "Odpowiedzi, które widać i można dotknąć",
        summary: "Stella rysuje wykresy, tabele i przyciski bezpośrednio w odpowiedziach, gdy to pomaga, a aktualizacje już się nie zacinają.",
        highlights: [
          { title: "Narysowane w odpowiedzi", text: "Gdy wykres, tabela lub kilka przycisków powiedzą więcej niż słowa, Stella umieszcza je prosto w odpowiedzi. Odpowiedzi z tabelami lub rysunkami zajmują całą szerokość czatu, a małe pozostają zwarte." },
          { title: "Aktualizacje się nie zacinają", text: "Jeśli Stella została zamknięta w złym momencie podczas aktualizacji, mogła przestać widzieć nowe wersje. Teraz sama to naprawia i zamyka się łagodniej." },
        ],
      },
      pt: {
        title: "Respostas para ver e tocar",
        summary: "A Stella desenha gráficos, tabelas e botões dentro das respostas quando isso ajuda, e as atualizações não travam mais.",
        highlights: [
          { title: "Desenhado na resposta", text: "Quando um gráfico, uma tabela ou alguns botões dizem mais que palavras, a Stella os coloca direto na resposta. Respostas com tabelas ou desenhos usam toda a largura do chat, e as pequenas continuam compactas." },
          { title: "Atualizações não travam", text: "Se a Stella fosse fechada na hora errada durante uma atualização, podia deixar de ver novas versões. Agora ela resolve isso sozinha e fecha com mais cuidado." },
        ],
      },
      ro: {
        title: "Răspunsuri pe care le vezi și le atingi",
        summary: "Stella desenează grafice, tabele și butoane direct în răspunsuri când ajută, iar actualizările nu se mai blochează.",
        highlights: [
          { title: "Desenat direct în răspuns", text: "Când un grafic, un tabel sau câteva butoane spun mai mult decât cuvintele, Stella le pune direct în răspuns. Răspunsurile cu tabele sau desene folosesc toată lățimea chatului, iar cele mici rămân compacte." },
          { title: "Actualizările nu se blochează", text: "Dacă Stella era închisă într-un moment nepotrivit în timpul unei actualizări, putea să nu mai vadă versiunile noi. Acum rezolvă singură asta și se închide mai blând." },
        ],
      },
      ru: {
        title: "Ответы, которые можно увидеть и нажать",
        summary: "Stella рисует графики, таблицы и кнопки прямо в ответах, когда это помогает, а обновления больше не застревают.",
        highlights: [
          { title: "Прямо в ответе", text: "Когда график, таблица или пара кнопок скажут больше слов, Stella помещает их прямо в ответ. Ответы с таблицами или рисунками занимают всю ширину чата, а маленькие остаются компактными." },
          { title: "Обновления не застревают", text: "Если Stella закрывалась в неудачный момент во время обновления, она могла перестать видеть новые версии. Теперь она сама это исправляет и закрывается бережнее." },
        ],
      },
      sv: {
        title: "Svar du kan se och trycka på",
        summary: "Stella ritar diagram, tabeller och knappar direkt i sina svar när det hjälper, och uppdateringar fastnar inte längre.",
        highlights: [
          { title: "Ritat direkt i svaret", text: "När ett diagram, en tabell eller några knappar säger det bättre än ord lägger Stella dem direkt i svaret. Svar med tabeller eller ritningar använder hela chattens bredd, och små förblir kompakta." },
          { title: "Uppdateringar fastnar inte", text: "Om Stella stängdes i fel ögonblick under en uppdatering kunde den sluta se nya versioner. Nu rättar den till det själv och stänger mer varsamt." },
        ],
      },
      th: {
        title: "คำตอบที่ดูและแตะได้",
        summary: "Stella วาดกราฟ ตาราง และปุ่มลงในคำตอบโดยตรงเมื่อช่วยได้ และการอัปเดตไม่ค้างอีกต่อไป",
        highlights: [
          { title: "วาดในคำตอบเลย", text: "เมื่อกราฟ ตาราง หรือปุ่มไม่กี่ปุ่มสื่อได้ดีกว่าคำพูด Stella จะใส่ไว้ในคำตอบโดยตรง คำตอบที่มีตารางหรือภาพวาดจะใช้ความกว้างเต็มของแชต ส่วนชิ้นเล็กจะยังกะทัดรัด" },
          { title: "การอัปเดตไม่ค้าง", text: "ถ้า Stella ถูกปิดผิดจังหวะระหว่างอัปเดต อาจทำให้มองไม่เห็นเวอร์ชันใหม่ ตอนนี้ Stella จัดการเองได้และปิดตัวอย่างนุ่มนวลขึ้น" },
        ],
      },
      tr: {
        title: "Görüp dokunabileceğin yanıtlar",
        summary: "Stella işe yaradığında grafikleri, tabloları ve düğmeleri doğrudan yanıtlarının içine çiziyor; güncellemeler de artık takılmıyor.",
        highlights: [
          { title: "Doğrudan yanıtın içinde", text: "Bir grafik, bir tablo ya da birkaç düğme sözcüklerden iyi anlattığında Stella onları doğrudan yanıtına koyar. Tablo veya çizim içeren yanıtlar sohbetin tüm genişliğini kullanır, küçükler derli toplu kalır." },
          { title: "Güncellemeler takılmıyor", text: "Stella güncelleme sırasında yanlış anda kapatılırsa yeni sürümleri görmeyi bırakabiliyordu. Artık bunu kendisi düzeltiyor ve daha nazik kapanıyor." },
        ],
      },
      vi: {
        title: "Câu trả lời bạn có thể xem và chạm",
        summary: "Stella vẽ biểu đồ, bảng và nút ngay trong câu trả lời khi hữu ích, và các bản cập nhật không còn bị kẹt.",
        highlights: [
          { title: "Vẽ ngay trong câu trả lời", text: "Khi một biểu đồ, một bảng hay vài nút bấm nói rõ hơn lời, Stella đặt chúng ngay trong câu trả lời. Câu trả lời có bảng hoặc hình vẽ dùng toàn bộ chiều rộng khung chat, còn những cái nhỏ vẫn gọn gàng." },
          { title: "Cập nhật không bị kẹt", text: "Nếu Stella bị đóng sai thời điểm trong lúc cập nhật, nó có thể không còn thấy phiên bản mới. Giờ Stella tự dọn dẹp việc đó và đóng nhẹ nhàng hơn." },
        ],
      },
      "zh-Hans": {
        title: "看得见、点得了的回答",
        summary: "在有帮助时，Stella 会直接在回答里画出图表、表格和按钮，更新也不会再卡住。",
        highlights: [
          { title: "直接画在回答里", text: "当一张图表、一个表格或几个按钮比文字更清楚时，Stella 会把它们直接放进回复里。带表格或图的回复会用满聊天的宽度，小的则保持紧凑。" },
          { title: "更新不再卡住", text: "如果 Stella 在更新时恰好在不对的时刻被关闭，它可能再也看不到新版本。现在它会自己清理好，并且关闭得更温和。" },
        ],
      },
      "zh-Hant": {
        title: "看得見、點得了的回答",
        summary: "在有幫助時，Stella 會直接在回答裡畫出圖表、表格和按鈕，更新也不會再卡住。",
        highlights: [
          { title: "直接畫在回答裡", text: "當一張圖表、一個表格或幾個按鈕比文字更清楚時，Stella 會把它們直接放進回覆裡。帶表格或圖的回覆會用滿聊天的寬度，小的則保持精簡。" },
          { title: "更新不再卡住", text: "如果 Stella 在更新時恰好在不對的時刻被關閉，它可能再也看不到新版本。現在它會自己清理好，並且關閉得更溫和。" },
        ],
      },
    },
  },  {
    date: "2026-12-08",
    release: 98,
    at: "2026-12-08T10:19:26.000Z",
    title: "Web and phone stay up to date",
    summary: "If you've changed your own Stella, Stella on the web and your phone now gets every update again.",
    tags: ["Fixes"],
    translations: {
      ar: { title: "الويب والهاتف محدّثان دائمًا", summary: "إذا غيّرت نسختك من Stella، فإن Stella على الويب وعلى هاتفك يحصل الآن على كل تحديث من جديد." },
      cs: { title: "Web a telefon zase držíte aktuální", summary: "Pokud jste si Stellu upravili, Stella na webu a v telefonu teď opět dostává každou aktualizaci." },
      da: { title: "Nettet og telefonen holder sig opdateret", summary: "Har du ændret din egen Stella, får Stella på nettet og din telefon nu hver opdatering igen." },
      de: { title: "Web und Handy bleiben aktuell", summary: "Wenn du deine eigene Stella angepasst hast, bekommt Stella im Web und auf dem Handy jetzt wieder jedes Update." },
      el: { title: "Web και κινητό μένουν ενημερωμένα", summary: "Αν έχετε αλλάξει τη δική σας Stella, η Stella στο web και στο κινητό σας παίρνει ξανά κάθε ενημέρωση." },
      es: { title: "La web y el móvil siguen al día", summary: "Si has cambiado tu propia Stella, Stella en la web y en tu móvil vuelve a recibir cada actualización." },
      fi: { title: "Verkko ja puhelin pysyvät ajan tasalla", summary: "Jos olet muokannut omaa Stellaasi, Stella verkossa ja puhelimessa saa taas jokaisen päivityksen." },
      fr: { title: "Le web et le téléphone restent à jour", summary: "Si vous avez modifié votre propre Stella, Stella sur le web et sur votre téléphone reçoit de nouveau chaque mise à jour." },
      he: { title: "הרשת והטלפון נשארים מעודכנים", summary: "אם שינית את Stella שלך, Stella ברשת ובטלפון מקבלת שוב כל עדכון." },
      hi: { title: "वेब और फ़ोन अप टू डेट रहते हैं", summary: "अगर आपने अपनी Stella बदली है, तो वेब और आपके फ़ोन पर Stella को अब फिर से हर अपडेट मिलता है।" },
      hu: { title: "A web és a telefon naprakész marad", summary: "Ha módosítottad a saját Stelládat, a weben és a telefonodon futó Stella most újra megkap minden frissítést." },
      id: { title: "Web dan ponsel tetap terbaru", summary: "Jika Anda mengubah Stella Anda sendiri, Stella di web dan ponsel kini kembali mendapat setiap pembaruan." },
      it: { title: "Web e telefono restano aggiornati", summary: "Se hai modificato la tua Stella, Stella sul web e sul telefono riceve di nuovo ogni aggiornamento." },
      ja: { title: "Web とスマホも最新に", summary: "自分用に Stella を変更している場合も、Web とスマホの Stella に再び毎回のアップデートが届くようになりました。" },
      ko: { title: "웹과 휴대폰도 최신 상태로", summary: "직접 Stella를 바꿨다면, 이제 웹과 휴대폰의 Stella도 다시 모든 업데이트를 받습니다." },
      nb: { title: "Nettet og telefonen holder seg oppdatert", summary: "Har du endret din egen Stella, får Stella på nettet og telefonen nå hver oppdatering igjen." },
      nl: { title: "Web en telefoon blijven bij", summary: "Heb je je eigen Stella aangepast, dan krijgt Stella op het web en je telefoon nu weer elke update." },
      pl: { title: "Wersja w sieci i na telefonie znów aktualna", summary: "Jeśli zmieniłeś własną Stellę, Stella w przeglądarce i na telefonie znów dostaje każdą aktualizację." },
      pt: { title: "Web e celular sempre atualizados", summary: "Se você alterou a sua própria Stella, a Stella na web e no celular volta a receber cada atualização." },
      ro: { title: "Web-ul și telefonul rămân la zi", summary: "Dacă ți-ai modificat propria Stella, Stella pe web și pe telefon primește din nou fiecare actualizare." },
      ru: { title: "Веб и телефон снова обновляются", summary: "Если вы меняли свою Stella, Stella в браузере и на телефоне снова получает каждое обновление." },
      sv: { title: "Webben och telefonen håller sig uppdaterade", summary: "Har du ändrat din egen Stella får Stella på webben och i telefonen nu varje uppdatering igen." },
      th: { title: "เว็บและโทรศัพท์อัปเดตอยู่เสมอ", summary: "ถ้าคุณปรับแต่ง Stella ของตัวเอง ตอนนี้ Stella บนเว็บและโทรศัพท์จะได้รับทุกอัปเดตอีกครั้ง" },
      tr: { title: "Web ve telefon güncel kalıyor", summary: "Kendi Stella'nızı değiştirdiyseniz, web'deki ve telefonunuzdaki Stella artık yine her güncellemeyi alıyor." },
      vi: { title: "Web và điện thoại luôn được cập nhật", summary: "Nếu bạn đã chỉnh Stella của riêng mình, Stella trên web và điện thoại giờ lại nhận được mọi bản cập nhật." },
      "zh-Hans": { title: "网页和手机保持最新", summary: "如果你改过自己的 Stella，网页和手机上的 Stella 现在会重新收到每次更新。" },
      "zh-Hant": { title: "網頁和手機保持最新", summary: "如果你改過自己的 Stella，網頁和手機上的 Stella 現在會重新收到每次更新。" },
    },
  },
  {
    date: "2026-12-08",
    release: 97,
    at: "2026-12-08T09:48:09.000Z",
    title: "Start chatting right away",
    summary: "A new Stella opens straight into the chat, with things to try and a next step to tap.",
    tags: ["New"],
    highlights: [
      { title: "Straight into the chat", text: "A new Stella opens right in the chat, with no setup card first. Tap one of three things to try, like finding out what's slowing your computer, or just say what you need. The welcome now comes in your language." },
      { title: "See what Stella can do", text: "The welcome plays short demos of errands, shopping, work and building things, so you can see what to ask for." },
      { title: "One next step to tap", text: "Your first answers end with one suggested next step. Tap it to keep going." },
    ],
    translations: {
      ar: {
        title: "ابدأ الدردشة فورًا",
        summary: "تفتح Stella الجديدة مباشرةً على الدردشة، مع أشياء لتجربتها وخطوة تالية تنقر عليها.",
        highlights: [
          { title: "مباشرةً إلى الدردشة", text: "تفتح Stella الجديدة على الدردشة مباشرةً، دون بطاقة إعداد أولًا. انقر على واحد من ثلاثة أشياء لتجربتها، مثل معرفة ما يبطئ حاسوبك، أو قل ببساطة ما تحتاجه. والترحيب الآن بلغتك." },
          { title: "اكتشف ما تستطيع Stella فعله", text: "يعرض الترحيب عروضًا قصيرة للمهام اليومية والتسوق والعمل وبناء الأشياء، لترى ما يمكنك طلبه." },
          { title: "خطوة تالية بنقرة واحدة", text: "تنتهي إجاباتك الأولى بخطوة تالية مقترحة واحدة. انقر عليها لتتابع." },
        ],
      },
      cs: {
        title: "Začněte chatovat hned",
        summary: "Nová Stella se otevře rovnou v chatu, s nápady k vyzkoušení a dalším krokem na klepnutí.",
        highlights: [
          { title: "Rovnou do chatu", text: "Nová Stella se otevře přímo v chatu, bez úvodní karty nastavení. Klepněte na jednu ze tří věcí k vyzkoušení, třeba zjistit, co zpomaluje váš počítač, nebo prostě řekněte, co potřebujete. Uvítání je teď ve vašem jazyce." },
          { title: "Podívejte se, co Stella umí", text: "Uvítání přehraje krátké ukázky pochůzek, nakupování, práce a tvoření, abyste viděli, o co si můžete říct." },
          { title: "Další krok na klepnutí", text: "Vaše první odpovědi končí jedním navrženým dalším krokem. Klepněte na něj a pokračujte." },
        ],
      },
      da: {
        title: "Kom i gang med det samme",
        summary: "En ny Stella åbner direkte i chatten, med ting at prøve og et næste skridt at trykke på.",
        highlights: [
          { title: "Direkte ind i chatten", text: "En ny Stella åbner lige i chatten uden et opsætningskort først. Tryk på en af tre ting at prøve, som at finde ud af, hvad der gør din computer langsom, eller sig bare, hvad du har brug for. Velkomsten er nu på dit sprog." },
          { title: "Se hvad Stella kan", text: "Velkomsten viser korte demoer af ærinder, indkøb, arbejde og at bygge ting, så du kan se, hvad du kan bede om." },
          { title: "Et næste skridt at trykke på", text: "Dine første svar slutter med ét foreslået næste skridt. Tryk på det for at fortsætte." },
        ],
      },
      de: {
        title: "Sofort loschatten",
        summary: "Eine neue Stella öffnet direkt im Chat, mit Ideen zum Ausprobieren und einem nächsten Schritt zum Antippen.",
        highlights: [
          { title: "Direkt in den Chat", text: "Eine neue Stella öffnet direkt im Chat, ohne Einrichtungskarte vorab. Tippe auf eine von drei Ideen zum Ausprobieren, etwa herausfinden, was deinen Computer bremst, oder sag einfach, was du brauchst. Die Begrüßung kommt jetzt in deiner Sprache." },
          { title: "Sieh, was Stella kann", text: "Die Begrüßung zeigt kurze Demos zu Erledigungen, Einkaufen, Arbeit und Bauen, damit du siehst, worum du bitten kannst." },
          { title: "Ein nächster Schritt zum Antippen", text: "Deine ersten Antworten enden mit einem vorgeschlagenen nächsten Schritt. Tipp ihn an, um weiterzumachen." },
        ],
      },
      el: {
        title: "Ξεκινήστε να συνομιλείτε αμέσως",
        summary: "Η νέα Stella ανοίγει κατευθείαν στη συνομιλία, με πράγματα να δοκιμάσετε και ένα επόμενο βήμα με ένα πάτημα.",
        highlights: [
          { title: "Κατευθείαν στη συνομιλία", text: "Η νέα Stella ανοίγει απευθείας στη συνομιλία, χωρίς κάρτα ρύθμισης πρώτα. Πατήστε ένα από τρία πράγματα για δοκιμή, όπως να βρείτε τι επιβραδύνει τον υπολογιστή σας, ή απλώς πείτε τι χρειάζεστε. Το καλωσόρισμα είναι πλέον στη γλώσσα σας." },
          { title: "Δείτε τι μπορεί να κάνει η Stella", text: "Το καλωσόρισμα δείχνει σύντομα demo με δουλειές, ψώνια, εργασία και κατασκευές, ώστε να δείτε τι μπορείτε να ζητήσετε." },
          { title: "Ένα επόμενο βήμα με ένα πάτημα", text: "Οι πρώτες σας απαντήσεις τελειώνουν με ένα προτεινόμενο επόμενο βήμα. Πατήστε το για να συνεχίσετε." },
        ],
      },
      es: {
        title: "Empieza a chatear al instante",
        summary: "Una Stella nueva se abre directamente en el chat, con cosas para probar y un siguiente paso para tocar.",
        highlights: [
          { title: "Directo al chat", text: "Una Stella nueva se abre directamente en el chat, sin tarjeta de configuración previa. Toca una de tres cosas para probar, como averiguar qué ralentiza tu ordenador, o simplemente di lo que necesitas. La bienvenida ahora está en tu idioma." },
          { title: "Mira lo que Stella puede hacer", text: "La bienvenida muestra demos cortas de recados, compras, trabajo y creación, para que veas qué puedes pedir." },
          { title: "Un siguiente paso para tocar", text: "Tus primeras respuestas terminan con un siguiente paso sugerido. Tócalo para seguir." },
        ],
      },
      fi: {
        title: "Aloita keskustelu heti",
        summary: "Uusi Stella avautuu suoraan keskusteluun, ja siinä on kokeiltavaa ja napautettava seuraava askel.",
        highlights: [
          { title: "Suoraan keskusteluun", text: "Uusi Stella avautuu suoraan keskusteluun ilman käyttöönottokorttia. Napauta yhtä kolmesta kokeiltavasta asiasta, esimerkiksi selvitä, mikä hidastaa tietokonettasi, tai kerro vain, mitä tarvitset. Tervetulotoivotus on nyt sinun kielelläsi." },
          { title: "Katso, mitä Stella osaa", text: "Tervetulotoivotus näyttää lyhyitä esittelyjä asioinnista, ostoksista, työstä ja rakentamisesta, jotta näet, mitä voit pyytää." },
          { title: "Seuraava askel napautuksella", text: "Ensimmäiset vastauksesi päättyvät yhteen ehdotettuun seuraavaan askeleeseen. Napauta sitä jatkaaksesi." },
        ],
      },
      fr: {
        title: "Discutez tout de suite",
        summary: "Une nouvelle Stella s'ouvre directement dans le chat, avec des choses à essayer et une prochaine étape à toucher.",
        highlights: [
          { title: "Directement dans le chat", text: "Une nouvelle Stella s'ouvre directement dans le chat, sans carte de configuration au préalable. Touchez l'une des trois choses à essayer, comme découvrir ce qui ralentit votre ordinateur, ou dites simplement ce dont vous avez besoin. L'accueil est maintenant dans votre langue." },
          { title: "Découvrez ce que Stella sait faire", text: "L'accueil montre de courtes démos de courses, d'achats, de travail et de création, pour voir ce que vous pouvez demander." },
          { title: "Une prochaine étape à toucher", text: "Vos premières réponses se terminent par une prochaine étape suggérée. Touchez-la pour continuer." },
        ],
      },
      he: {
        title: "מתחילים לשוחח מיד",
        summary: "Stella חדשה נפתחת ישר בצ'אט, עם דברים לנסות וצעד הבא שאפשר להקיש עליו.",
        highlights: [
          { title: "ישר לצ'אט", text: "Stella חדשה נפתחת ישר בצ'אט, בלי כרטיס הגדרה קודם. הקש על אחד משלושה דברים לנסות, למשל לגלות מה מאט את המחשב שלך, או פשוט אמור מה אתה צריך. קבלת הפנים מגיעה עכשיו בשפה שלך." },
          { title: "ראו מה Stella יודעת לעשות", text: "קבלת הפנים מציגה הדגמות קצרות של סידורים, קניות, עבודה ובנייה, כדי שתראו מה אפשר לבקש." },
          { title: "צעד הבא בהקשה", text: "התשובות הראשונות שלך מסתיימות בצעד הבא מוצע אחד. הקש עליו כדי להמשיך." },
        ],
      },
      hi: {
        title: "तुरंत चैट शुरू करें",
        summary: "नई Stella सीधे चैट में खुलती है, आज़माने के लिए कुछ चीज़ों और टैप करने लायक एक अगले कदम के साथ।",
        highlights: [
          { title: "सीधे चैट में", text: "नई Stella पहले किसी सेटअप कार्ड के बिना सीधे चैट में खुलती है। आज़माने के लिए तीन में से एक चीज़ पर टैप करें, जैसे यह पता लगाना कि आपका कंप्यूटर धीमा क्यों है, या बस बताइए कि आपको क्या चाहिए। स्वागत अब आपकी भाषा में है।" },
          { title: "देखें Stella क्या कर सकती है", text: "स्वागत में काम-काज, खरीदारी, काम और चीज़ें बनाने के छोटे डेमो चलते हैं, ताकि आप देख सकें कि क्या माँगना है।" },
          { title: "टैप करने लायक अगला कदम", text: "आपके पहले जवाब एक सुझाए गए अगले कदम के साथ खत्म होते हैं। आगे बढ़ने के लिए उस पर टैप करें।" },
        ],
      },
      hu: {
        title: "Csevegj azonnal",
        summary: "Az új Stella egyenesen a csevegésben nyílik meg, kipróbálnivalókkal és egy koppintható következő lépéssel.",
        highlights: [
          { title: "Egyenesen a csevegésbe", text: "Az új Stella közvetlenül a csevegésben nyílik meg, beállítókártya nélkül. Koppints a három kipróbálnivaló egyikére, például derítsd ki, mi lassítja a számítógépedet, vagy egyszerűen mondd el, mire van szükséged. Az üdvözlés most már a te nyelveden szól." },
          { title: "Nézd meg, mire képes Stella", text: "Az üdvözlés rövid bemutatókat játszik le ügyintézésről, vásárlásról, munkáról és alkotásról, hogy lásd, mit kérhetsz." },
          { title: "Egy koppintható következő lépés", text: "Az első válaszaid egy javasolt következő lépéssel zárulnak. Koppints rá a folytatáshoz." },
        ],
      },
      id: {
        title: "Langsung mulai mengobrol",
        summary: "Stella baru langsung terbuka di obrolan, dengan hal untuk dicoba dan satu langkah berikutnya untuk diketuk.",
        highlights: [
          { title: "Langsung ke obrolan", text: "Stella baru langsung terbuka di obrolan, tanpa kartu penyiapan lebih dulu. Ketuk salah satu dari tiga hal untuk dicoba, misalnya mencari tahu apa yang memperlambat komputer Anda, atau cukup katakan apa yang Anda butuhkan. Sambutannya kini dalam bahasa Anda." },
          { title: "Lihat apa yang bisa dilakukan Stella", text: "Sambutan memutar demo singkat tentang urusan sehari-hari, belanja, pekerjaan, dan membuat sesuatu, agar Anda tahu apa yang bisa diminta." },
          { title: "Satu langkah berikutnya untuk diketuk", text: "Jawaban pertama Anda diakhiri dengan satu saran langkah berikutnya. Ketuk untuk melanjutkan." },
        ],
      },
      it: {
        title: "Inizia subito a chattare",
        summary: "Una nuova Stella si apre direttamente nella chat, con cose da provare e un passo successivo da toccare.",
        highlights: [
          { title: "Dritti nella chat", text: "Una nuova Stella si apre direttamente nella chat, senza una scheda di configurazione prima. Tocca una di tre cose da provare, come scoprire cosa rallenta il tuo computer, oppure di' semplicemente di cosa hai bisogno. Il benvenuto ora è nella tua lingua." },
          { title: "Scopri cosa sa fare Stella", text: "Il benvenuto mostra brevi demo di commissioni, acquisti, lavoro e creazione, così vedi cosa puoi chiedere." },
          { title: "Un passo successivo da toccare", text: "Le tue prime risposte finiscono con un passo successivo suggerito. Toccalo per continuare." },
        ],
      },
      ja: {
        title: "すぐにチャットを始められます",
        summary: "新しい Stella はすぐにチャットが開き、試せることと、タップできる次の一歩が表示されます。",
        highlights: [
          { title: "すぐにチャットへ", text: "新しい Stella は設定カードを挟まず、そのままチャットで開きます。パソコンが遅い原因を調べるなど、試せる 3 つのことから 1 つをタップするか、やりたいことをそのまま伝えてください。ウェルカムメッセージもあなたの言語で表示されます。" },
          { title: "Stella にできることを見る", text: "ウェルカム画面で、用事、買い物、仕事、ものづくりの短いデモが流れるので、何を頼めるかがわかります。" },
          { title: "タップできる次の一歩", text: "最初のいくつかの回答の最後に、おすすめの次の一歩が 1 つ表示されます。タップすると続けられます。" },
        ],
      },
      ko: {
        title: "바로 채팅을 시작하세요",
        summary: "새 Stella는 바로 채팅으로 열리고, 해볼 만한 일과 탭할 수 있는 다음 단계를 보여 줍니다.",
        highlights: [
          { title: "바로 채팅으로", text: "새 Stella는 설정 카드 없이 바로 채팅으로 열립니다. 컴퓨터가 느린 이유 찾기처럼 해볼 만한 세 가지 중 하나를 탭하거나, 필요한 것을 그냥 말해 보세요. 환영 인사도 이제 사용자의 언어로 나옵니다." },
          { title: "Stella가 할 수 있는 일 보기", text: "환영 화면에서 심부름, 쇼핑, 업무, 만들기에 대한 짧은 데모가 재생되어 무엇을 부탁할 수 있는지 알 수 있습니다." },
          { title: "탭 한 번으로 다음 단계", text: "처음 몇 번의 답변은 추천 다음 단계 하나로 끝납니다. 탭해서 계속 진행하세요." },
        ],
      },
      nb: {
        title: "Kom i gang med en gang",
        summary: "En ny Stella åpner rett i chatten, med ting å prøve og et neste steg å trykke på.",
        highlights: [
          { title: "Rett inn i chatten", text: "En ny Stella åpner rett i chatten, uten et oppsettkort først. Trykk på én av tre ting å prøve, som å finne ut hva som gjør datamaskinen din treg, eller bare si hva du trenger. Velkomsten er nå på ditt språk." },
          { title: "Se hva Stella kan", text: "Velkomsten viser korte demoer av ærend, handling, arbeid og å bygge ting, så du ser hva du kan be om." },
          { title: "Et neste steg å trykke på", text: "De første svarene dine slutter med ett foreslått neste steg. Trykk på det for å fortsette." },
        ],
      },
      nl: {
        title: "Meteen beginnen met chatten",
        summary: "Een nieuwe Stella opent direct in de chat, met dingen om te proberen en een volgende stap om op te tikken.",
        highlights: [
          { title: "Meteen de chat in", text: "Een nieuwe Stella opent direct in de chat, zonder eerst een instelkaart. Tik op een van drie dingen om te proberen, zoals uitzoeken wat je computer vertraagt, of zeg gewoon wat je nodig hebt. Het welkom is nu in jouw taal." },
          { title: "Zie wat Stella kan", text: "Het welkom speelt korte demo's van boodschappen, winkelen, werk en dingen bouwen, zodat je ziet wat je kunt vragen." },
          { title: "Een volgende stap om op te tikken", text: "Je eerste antwoorden eindigen met één voorgestelde volgende stap. Tik erop om verder te gaan." },
        ],
      },
      pl: {
        title: "Zacznij rozmowę od razu",
        summary: "Nowa Stella otwiera się od razu w czacie, z rzeczami do wypróbowania i kolejnym krokiem do stuknięcia.",
        highlights: [
          { title: "Prosto do czatu", text: "Nowa Stella otwiera się od razu w czacie, bez karty konfiguracji na początek. Stuknij jedną z trzech rzeczy do wypróbowania, na przykład sprawdzenie, co spowalnia komputer, albo po prostu powiedz, czego potrzebujesz. Powitanie jest teraz w Twoim języku." },
          { title: "Zobacz, co potrafi Stella", text: "Powitanie pokazuje krótkie dema sprawunków, zakupów, pracy i tworzenia, żebyś wiedział, o co możesz poprosić." },
          { title: "Kolejny krok do stuknięcia", text: "Twoje pierwsze odpowiedzi kończą się jednym proponowanym kolejnym krokiem. Stuknij go, aby kontynuować." },
        ],
      },
      pt: {
        title: "Comece a conversar na hora",
        summary: "Uma Stella nova abre direto no chat, com coisas para experimentar e um próximo passo para tocar.",
        highlights: [
          { title: "Direto para o chat", text: "Uma Stella nova abre direto no chat, sem um cartão de configuração antes. Toque em uma de três coisas para experimentar, como descobrir o que está deixando seu computador lento, ou simplesmente diga do que precisa. As boas-vindas agora vêm no seu idioma." },
          { title: "Veja o que a Stella sabe fazer", text: "As boas-vindas mostram demos curtas de tarefas, compras, trabalho e criação, para você ver o que pode pedir." },
          { title: "Um próximo passo para tocar", text: "Suas primeiras respostas terminam com um próximo passo sugerido. Toque nele para continuar." },
        ],
      },
      ro: {
        title: "Începe conversația imediat",
        summary: "O Stella nouă se deschide direct în chat, cu lucruri de încercat și un pas următor pe care să apeși.",
        highlights: [
          { title: "Direct în chat", text: "O Stella nouă se deschide direct în chat, fără un card de configurare la început. Apasă pe unul dintre cele trei lucruri de încercat, cum ar fi să afli ce îți încetinește computerul, sau spune pur și simplu de ce ai nevoie. Mesajul de bun venit este acum în limba ta." },
          { title: "Vezi ce poate face Stella", text: "Mesajul de bun venit arată demonstrații scurte despre treburi, cumpărături, muncă și construit lucruri, ca să vezi ce poți cere." },
          { title: "Un pas următor la o apăsare", text: "Primele tale răspunsuri se încheie cu un pas următor sugerat. Apasă pe el ca să continui." },
        ],
      },
      ru: {
        title: "Начинайте общаться сразу",
        summary: "Новая Stella открывается сразу в чате: с идеями, что попробовать, и следующим шагом, который можно нажать.",
        highlights: [
          { title: "Сразу в чат", text: "Новая Stella открывается прямо в чате, без карточки настройки. Нажмите одну из трёх идей, например узнать, что тормозит компьютер, или просто скажите, что вам нужно. Приветствие теперь на вашем языке." },
          { title: "Посмотрите, что умеет Stella", text: "В приветствии идут короткие демо: дела, покупки, работа и создание, чтобы было видно, о чём можно попросить." },
          { title: "Следующий шаг одним нажатием", text: "Первые ответы заканчиваются одним предложенным следующим шагом. Нажмите на него, чтобы продолжить." },
        ],
      },
      sv: {
        title: "Börja chatta direkt",
        summary: "En ny Stella öppnas direkt i chatten, med saker att prova och ett nästa steg att trycka på.",
        highlights: [
          { title: "Direkt in i chatten", text: "En ny Stella öppnas direkt i chatten, utan ett inställningskort först. Tryck på en av tre saker att prova, till exempel att ta reda på vad som gör datorn långsam, eller säg bara vad du behöver. Välkomnandet är nu på ditt språk." },
          { title: "Se vad Stella kan", text: "Välkomnandet visar korta demos av ärenden, shopping, arbete och att bygga saker, så att du ser vad du kan be om." },
          { title: "Ett nästa steg att trycka på", text: "Dina första svar slutar med ett föreslaget nästa steg. Tryck på det för att fortsätta." },
        ],
      },
      th: {
        title: "เริ่มแชตได้ทันที",
        summary: "Stella ใหม่เปิดเข้าสู่แชตทันที พร้อมสิ่งที่ลองทำได้และขั้นตอนถัดไปให้แตะ",
        highlights: [
          { title: "เข้าสู่แชตทันที", text: "Stella ใหม่จะเปิดเข้าสู่แชตโดยตรง ไม่มีการ์ดตั้งค่าก่อน แตะหนึ่งในสามสิ่งที่ลองทำได้ เช่น หาว่าอะไรทำให้คอมพิวเตอร์ช้า หรือบอกสิ่งที่คุณต้องการได้เลย และตอนนี้ข้อความต้อนรับเป็นภาษาของคุณแล้ว" },
          { title: "ดูว่า Stella ทำอะไรได้บ้าง", text: "หน้าต้อนรับจะเล่นเดโมสั้น ๆ เรื่องธุระ การช้อปปิ้ง งาน และการสร้างสิ่งต่าง ๆ เพื่อให้คุณเห็นว่าขออะไรได้บ้าง" },
          { title: "ขั้นตอนถัดไปแค่แตะ", text: "คำตอบแรก ๆ ของคุณจะจบด้วยขั้นตอนถัดไปที่แนะนำหนึ่งอย่าง แตะเพื่อทำต่อ" },
        ],
      },
      tr: {
        title: "Hemen sohbete başlayın",
        summary: "Yeni bir Stella doğrudan sohbette açılır; denenecek şeyler ve dokunulacak bir sonraki adımla.",
        highlights: [
          { title: "Doğrudan sohbete", text: "Yeni bir Stella, önce bir kurulum kartı olmadan doğrudan sohbette açılır. Bilgisayarınızı neyin yavaşlattığını bulmak gibi denenecek üç şeyden birine dokunun ya da neye ihtiyacınız olduğunu söyleyin. Karşılama artık sizin dilinizde." },
          { title: "Stella'nın neler yapabildiğini görün", text: "Karşılama ekranı işler, alışveriş, çalışma ve bir şeyler yapma üzerine kısa demolar oynatır; böylece ne isteyebileceğinizi görürsünüz." },
          { title: "Dokunarak bir sonraki adım", text: "İlk yanıtlarınız önerilen tek bir sonraki adımla biter. Devam etmek için ona dokunun." },
        ],
      },
      vi: {
        title: "Bắt đầu trò chuyện ngay",
        summary: "Stella mới mở thẳng vào cuộc trò chuyện, với vài điều để thử và một bước tiếp theo để chạm.",
        highlights: [
          { title: "Thẳng vào cuộc trò chuyện", text: "Stella mới mở ngay trong cuộc trò chuyện, không có thẻ thiết lập trước. Chạm vào một trong ba điều để thử, như tìm xem điều gì làm máy tính chậm, hoặc chỉ cần nói bạn cần gì. Lời chào giờ đã có bằng ngôn ngữ của bạn." },
          { title: "Xem Stella làm được gì", text: "Màn chào mừng phát các bản demo ngắn về việc vặt, mua sắm, công việc và tạo dựng, để bạn thấy mình có thể nhờ gì." },
          { title: "Một bước tiếp theo để chạm", text: "Những câu trả lời đầu tiên kết thúc bằng một bước tiếp theo được gợi ý. Chạm vào để tiếp tục." },
        ],
      },
      "zh-Hans": {
        title: "马上开始聊天",
        summary: "新的 Stella 直接打开聊天，附带可以尝试的事情和一个点一下就能继续的下一步。",
        highlights: [
          { title: "直接进入聊天", text: "新的 Stella 直接在聊天中打开，不再先显示设置卡片。点一下三件可尝试的事情之一，比如找出电脑变慢的原因，或者直接说出你需要什么。欢迎语现在也会用你的语言显示。" },
          { title: "看看 Stella 能做什么", text: "欢迎界面会播放跑腿、购物、工作和动手创建的简短演示，让你知道可以让它做什么。" },
          { title: "点一下就是下一步", text: "你最初的几个回答会以一个建议的下一步结尾。点一下即可继续。" },
        ],
      },
      "zh-Hant": {
        title: "馬上開始聊天",
        summary: "新的 Stella 直接開啟聊天，附上可以嘗試的事情和一個點一下就能繼續的下一步。",
        highlights: [
          { title: "直接進入聊天", text: "新的 Stella 直接在聊天中開啟，不再先顯示設定卡片。點一下三件可嘗試的事情之一，例如找出電腦變慢的原因，或直接說出你需要什麼。歡迎詞現在也會以你的語言顯示。" },
          { title: "看看 Stella 能做什麼", text: "歡迎畫面會播放跑腿、購物、工作和動手打造的簡短示範，讓你知道可以請它做什麼。" },
          { title: "點一下就是下一步", text: "你最初的幾個回答會以一個建議的下一步作結。點一下即可繼續。" },
        ],
      },
    },
  },  {
    date: "2026-12-08",
    release: 96,
    at: "2026-12-08T08:19:00.000Z",
    title: "Your Apps work from your phone and the web",
    summary: "Apps that run on your computer now work from your phone and the web.",
    tags: ["New"],
    highlights: [
      { title: "Your Apps work from your phone and the web", text: "Apps that run a helper on one of your computers now work from your phone, the web and your other computers too: Stella sends their requests to that computer. If it's turned off, the App tells you which computer to turn on." },
    ],
    translations: {
      ar: {
        title: "تطبيقاتك تعمل من هاتفك ومن الويب",
        summary: "التطبيقات التي تعمل على حاسوبك تعمل الآن من هاتفك ومن الويب.",
        highlights: [
          { title: "تطبيقاتك تعمل من هاتفك ومن الويب", text: "التطبيقات التي تشغّل مساعدًا على أحد حواسيبك تعمل الآن أيضًا من هاتفك ومن الويب ومن حواسيبك الأخرى: ترسل Stella طلباتها إلى ذلك الحاسوب. وإذا كان مطفأً، يخبرك التطبيق بالحاسوب الذي عليك تشغيله." },
        ],
      },
      cs: {
        title: "Vaše aplikace fungují z telefonu i z webu",
        summary: "Aplikace, které běží na vašem počítači, teď fungují i z telefonu a z webu.",
        highlights: [
          { title: "Vaše aplikace fungují z telefonu i z webu", text: "Aplikace, které mají pomocníka na některém z vašich počítačů, teď fungují i z telefonu, z webu a z vašich dalších počítačů: Stella posílá jejich požadavky na ten počítač. Když je vypnutý, aplikace vám řekne, který počítač máte zapnout." },
        ],
      },
      da: {
        title: "Dine apps virker fra din telefon og på nettet",
        summary: "Apps, der kører på din computer, virker nu også fra din telefon og på nettet.",
        highlights: [
          { title: "Dine apps virker fra din telefon og på nettet", text: "Apps, der kører en hjælper på en af dine computere, virker nu også fra din telefon, på nettet og fra dine andre computere: Stella sender deres forespørgsler til den computer. Er den slukket, fortæller appen, hvilken computer du skal tænde." },
        ],
      },
      de: {
        title: "Deine Apps laufen auf dem Handy und im Web",
        summary: "Apps, die auf deinem Computer laufen, funktionieren jetzt auch auf dem Handy und im Web.",
        highlights: [
          { title: "Deine Apps laufen auf dem Handy und im Web", text: "Apps, die einen Helfer auf einem deiner Computer nutzen, funktionieren jetzt auch auf deinem Handy, im Web und auf deinen anderen Computern: Stella schickt ihre Anfragen an diesen Computer. Ist er ausgeschaltet, sagt dir die App, welchen Computer du einschalten musst." },
        ],
      },
      el: {
        title: "Οι εφαρμογές σας λειτουργούν από το κινητό και το web",
        summary: "Οι εφαρμογές που τρέχουν στον υπολογιστή σας λειτουργούν τώρα και από το κινητό σας και το web.",
        highlights: [
          { title: "Οι εφαρμογές σας λειτουργούν από το κινητό και το web", text: "Οι εφαρμογές που τρέχουν έναν βοηθό σε κάποιον από τους υπολογιστές σας λειτουργούν τώρα και από το κινητό σας, το web και τους άλλους υπολογιστές σας: η Stella στέλνει τα αιτήματά τους σε εκείνον τον υπολογιστή. Αν είναι κλειστός, η εφαρμογή σάς λέει ποιον υπολογιστή να ανοίξετε." },
        ],
      },
      es: {
        title: "Tus apps funcionan desde el móvil y la web",
        summary: "Las apps que se ejecutan en tu ordenador ahora funcionan desde tu móvil y la web.",
        highlights: [
          { title: "Tus apps funcionan desde el móvil y la web", text: "Las apps que usan un ayudante en uno de tus ordenadores ahora también funcionan desde tu móvil, la web y tus otros ordenadores: Stella envía sus peticiones a ese ordenador. Si está apagado, la app te dice qué ordenador tienes que encender." },
        ],
      },
      fi: {
        title: "Sovelluksesi toimivat puhelimella ja verkossa",
        summary: "Tietokoneellasi toimivat sovellukset toimivat nyt myös puhelimella ja verkossa.",
        highlights: [
          { title: "Sovelluksesi toimivat puhelimella ja verkossa", text: "Sovellukset, joiden apuri toimii jollakin tietokoneellasi, toimivat nyt myös puhelimella, verkossa ja muilla tietokoneillasi: Stella lähettää niiden pyynnöt sille tietokoneelle. Jos se on sammutettu, sovellus kertoo, mikä tietokone pitää käynnistää." },
        ],
      },
      fr: {
        title: "Vos apps fonctionnent depuis le téléphone et le web",
        summary: "Les apps qui tournent sur votre ordinateur fonctionnent désormais depuis votre téléphone et le web.",
        highlights: [
          { title: "Vos apps fonctionnent depuis le téléphone et le web", text: "Les apps qui utilisent un assistant sur l'un de vos ordinateurs fonctionnent désormais aussi depuis votre téléphone, le web et vos autres ordinateurs : Stella envoie leurs requêtes à cet ordinateur. S'il est éteint, l'app vous indique quel ordinateur allumer." },
        ],
      },
      he: {
        title: "האפליקציות שלך עובדות מהטלפון ומהרשת",
        summary: "אפליקציות שרצות על המחשב שלך עובדות עכשיו גם מהטלפון ומהרשת.",
        highlights: [
          { title: "האפליקציות שלך עובדות מהטלפון ומהרשת", text: "אפליקציות שמפעילות עוזר על אחד המחשבים שלך עובדות עכשיו גם מהטלפון, מהרשת ומהמחשבים האחרים שלך: Stella שולחת את הבקשות שלהן למחשב הזה. אם הוא כבוי, האפליקציה אומרת לך איזה מחשב להדליק." },
        ],
      },
      hi: {
        title: "आपके ऐप अब फ़ोन और वेब से चलते हैं",
        summary: "आपके कंप्यूटर पर चलने वाले ऐप अब आपके फ़ोन और वेब से भी काम करते हैं।",
        highlights: [
          { title: "आपके ऐप अब फ़ोन और वेब से चलते हैं", text: "जो ऐप आपके किसी कंप्यूटर पर एक हेल्पर चलाते हैं, वे अब आपके फ़ोन, वेब और आपके दूसरे कंप्यूटरों से भी काम करते हैं: Stella उनके अनुरोध उसी कंप्यूटर पर भेजती है। अगर वह बंद है, तो ऐप बता देता है कि कौन-सा कंप्यूटर चालू करना है।" },
        ],
      },
      hu: {
        title: "Az appjaid a telefonodról és a webről is működnek",
        summary: "A számítógépeden futó appok mostantól a telefonodról és a webről is működnek.",
        highlights: [
          { title: "Az appjaid a telefonodról és a webről is működnek", text: "Azok az appok, amelyek valamelyik számítógépeden segédet futtatnak, mostantól a telefonodról, a webről és a többi számítógépedről is működnek: a Stella arra a számítógépre küldi a kéréseiket. Ha ki van kapcsolva, az app megmondja, melyik számítógépet kell bekapcsolnod." },
        ],
      },
      id: {
        title: "Aplikasi Anda berjalan dari ponsel dan web",
        summary: "Aplikasi yang berjalan di komputer Anda kini juga bisa dipakai dari ponsel dan web.",
        highlights: [
          { title: "Aplikasi Anda berjalan dari ponsel dan web", text: "Aplikasi yang menjalankan pembantu di salah satu komputer Anda kini juga bisa dipakai dari ponsel, web, dan komputer Anda yang lain: Stella mengirim permintaannya ke komputer itu. Jika komputer itu mati, aplikasi memberi tahu komputer mana yang perlu dinyalakan." },
        ],
      },
      it: {
        title: "Le tue app funzionano dal telefono e dal web",
        summary: "Le app che girano sul tuo computer ora funzionano anche dal telefono e dal web.",
        highlights: [
          { title: "Le tue app funzionano dal telefono e dal web", text: "Le app che usano un assistente su uno dei tuoi computer ora funzionano anche dal telefono, dal web e dagli altri tuoi computer: Stella invia le loro richieste a quel computer. Se è spento, l'app ti dice quale computer accendere." },
        ],
      },
      ja: {
        title: "アプリがスマホとウェブから使えるように",
        summary: "パソコンで動くアプリが、スマホやウェブからも使えるようになりました。",
        highlights: [
          { title: "アプリがスマホとウェブから使えるように", text: "お使いのパソコンでヘルパーを動かすアプリが、スマホやウェブ、ほかのパソコンからも使えるようになりました。Stella がそのアプリのリクエストをそのパソコンに届けます。パソコンの電源が切れているときは、どのパソコンをつければよいかをアプリが知らせます。" },
        ],
      },
      ko: {
        title: "이제 휴대폰과 웹에서도 앱이 작동합니다",
        summary: "컴퓨터에서 실행되는 앱을 이제 휴대폰과 웹에서도 쓸 수 있습니다.",
        highlights: [
          { title: "이제 휴대폰과 웹에서도 앱이 작동합니다", text: "내 컴퓨터 중 하나에서 도우미를 실행하는 앱을 이제 휴대폰, 웹, 다른 컴퓨터에서도 쓸 수 있습니다. Stella가 앱의 요청을 그 컴퓨터로 보내 줍니다. 그 컴퓨터가 꺼져 있으면 어떤 컴퓨터를 켜야 하는지 앱이 알려 줍니다." },
        ],
      },
      nb: {
        title: "Appene dine virker fra telefonen og på nettet",
        summary: "Apper som kjører på datamaskinen din, virker nå også fra telefonen og på nettet.",
        highlights: [
          { title: "Appene dine virker fra telefonen og på nettet", text: "Apper som kjører en hjelper på en av datamaskinene dine, virker nå også fra telefonen, på nettet og fra de andre datamaskinene dine: Stella sender forespørslene deres til den datamaskinen. Er den slått av, sier appen hvilken datamaskin du må slå på." },
        ],
      },
      nl: {
        title: "Je apps werken vanaf je telefoon en het web",
        summary: "Apps die op je computer draaien, werken nu ook vanaf je telefoon en het web.",
        highlights: [
          { title: "Je apps werken vanaf je telefoon en het web", text: "Apps die een helper op een van je computers gebruiken, werken nu ook vanaf je telefoon, het web en je andere computers: Stella stuurt hun verzoeken naar die computer. Staat die uit, dan vertelt de app welke computer je moet aanzetten." },
        ],
      },
      pl: {
        title: "Twoje aplikacje działają z telefonu i z sieci",
        summary: "Aplikacje działające na Twoim komputerze działają teraz także z telefonu i z sieci.",
        highlights: [
          { title: "Twoje aplikacje działają z telefonu i z sieci", text: "Aplikacje, które uruchamiają pomocnika na jednym z Twoich komputerów, działają teraz także z telefonu, z sieci i z Twoich innych komputerów: Stella przesyła ich żądania do tego komputera. Gdy jest wyłączony, aplikacja mówi, który komputer trzeba włączyć." },
        ],
      },
      pt: {
        title: "Seus apps funcionam no celular e na web",
        summary: "Os apps que rodam no seu computador agora funcionam também no celular e na web.",
        highlights: [
          { title: "Seus apps funcionam no celular e na web", text: "Os apps que usam um assistente em um dos seus computadores agora funcionam também no celular, na web e nos seus outros computadores: a Stella envia as solicitações deles para esse computador. Se ele estiver desligado, o app diz qual computador ligar." },
        ],
      },
      ro: {
        title: "Aplicațiile tale merg de pe telefon și de pe web",
        summary: "Aplicațiile care rulează pe computerul tău merg acum și de pe telefon și de pe web.",
        highlights: [
          { title: "Aplicațiile tale merg de pe telefon și de pe web", text: "Aplicațiile care rulează un ajutor pe unul dintre computerele tale merg acum și de pe telefon, de pe web și de pe celelalte computere ale tale: Stella trimite cererile lor către acel computer. Dacă e oprit, aplicația îți spune ce computer să pornești." },
        ],
      },
      ru: {
        title: "Ваши приложения работают с телефона и в вебе",
        summary: "Приложения, которые работают на вашем компьютере, теперь доступны и с телефона, и в вебе.",
        highlights: [
          { title: "Ваши приложения работают с телефона и в вебе", text: "Приложения, которые запускают помощника на одном из ваших компьютеров, теперь работают и с телефона, и в вебе, и с других ваших компьютеров: Stella отправляет их запросы на этот компьютер. Если он выключен, приложение подскажет, какой компьютер нужно включить." },
        ],
      },
      sv: {
        title: "Dina appar fungerar från mobilen och webben",
        summary: "Appar som körs på din dator fungerar nu även från mobilen och webben.",
        highlights: [
          { title: "Dina appar fungerar från mobilen och webben", text: "Appar som kör en hjälpare på någon av dina datorer fungerar nu även från mobilen, webben och dina andra datorer: Stella skickar deras förfrågningar till den datorn. Är den avstängd säger appen vilken dator du ska slå på." },
        ],
      },
      th: {
        title: "แอปของคุณใช้งานได้จากโทรศัพท์และเว็บ",
        summary: "แอปที่ทำงานบนคอมพิวเตอร์ของคุณ ตอนนี้ใช้งานจากโทรศัพท์และเว็บได้แล้ว",
        highlights: [
          { title: "แอปของคุณใช้งานได้จากโทรศัพท์และเว็บ", text: "แอปที่ใช้ตัวช่วยบนคอมพิวเตอร์เครื่องใดเครื่องหนึ่งของคุณ ตอนนี้ใช้งานได้จากโทรศัพท์ เว็บ และคอมพิวเตอร์เครื่องอื่นของคุณด้วย โดย Stella จะส่งคำขอของแอปไปยังคอมพิวเตอร์เครื่องนั้น ถ้าเครื่องปิดอยู่ แอปจะบอกว่าต้องเปิดคอมพิวเตอร์เครื่องไหน" },
        ],
      },
      tr: {
        title: "Uygulamalarınız telefondan ve webden çalışıyor",
        summary: "Bilgisayarınızda çalışan uygulamalar artık telefonunuzdan ve webden de çalışıyor.",
        highlights: [
          { title: "Uygulamalarınız telefondan ve webden çalışıyor", text: "Bilgisayarlarınızdan birinde yardımcı çalıştıran uygulamalar artık telefonunuzdan, webden ve diğer bilgisayarlarınızdan da çalışıyor: Stella isteklerini o bilgisayara gönderir. Bilgisayar kapalıysa uygulama hangi bilgisayarı açmanız gerektiğini söyler." },
        ],
      },
      vi: {
        title: "Ứng dụng của bạn chạy được từ điện thoại và web",
        summary: "Các ứng dụng chạy trên máy tính của bạn giờ dùng được cả từ điện thoại và web.",
        highlights: [
          { title: "Ứng dụng của bạn chạy được từ điện thoại và web", text: "Các ứng dụng chạy một trình trợ giúp trên một trong các máy tính của bạn giờ cũng dùng được từ điện thoại, web và các máy tính khác của bạn: Stella gửi yêu cầu của chúng đến máy tính đó. Nếu máy đang tắt, ứng dụng sẽ cho bạn biết cần bật máy tính nào." },
        ],
      },
      "zh-Hans": {
        title: "你的应用可在手机和网页上使用",
        summary: "在你电脑上运行的应用，现在也能在手机和网页上使用。",
        highlights: [
          { title: "你的应用可在手机和网页上使用", text: "在你某台电脑上运行助手的应用，现在也能在手机、网页和你的其他电脑上使用：Stella 会把它们的请求发送到那台电脑。如果那台电脑关着，应用会告诉你需要打开哪台电脑。" },
        ],
      },
      "zh-Hant": {
        title: "你的應用程式可在手機和網頁上使用",
        summary: "在你電腦上執行的應用程式，現在也能在手機和網頁上使用。",
        highlights: [
          { title: "你的應用程式可在手機和網頁上使用", text: "在你某台電腦上執行助手的應用程式，現在也能在手機、網頁和你的其他電腦上使用：Stella 會把它們的請求傳送到那台電腦。如果那台電腦關著，應用程式會告訴你需要開啟哪台電腦。" },
        ],
      },
    },
  },  {
    date: "2026-12-08",
    release: 95,
    at: "2026-12-08T02:51:06.000Z",
    title: "Attachments stay reliable",
    summary: "Files you attach are kept safe until you send, and if one can't be read, the rest of your message still goes.",
    tags: ["Fixes"],
    highlights: [
      { title: "Attachments stay reliable", text: "Stella keeps a copy of each file the moment you attach it, so a file that's moved or deleted before you send, like one dragged from Outlook or a zip, no longer stops your message. If a file still can't be read, only that one is left out and Stella tells you." },
    ],
    translations: {
      ar: {
        title: "مرفقات يمكنك الاعتماد عليها",
        summary: "تبقى الملفات التي ترفقها محفوظة حتى ترسل، وإذا تعذّرت قراءة أحدها تُرسل بقية رسالتك على أي حال.",
        highlights: [
          { title: "مرفقات يمكنك الاعتماد عليها", text: "تحتفظ Stella بنسخة من كل ملف لحظة إرفاقه، فلم يعد نقل الملف الأصلي أو حذفه قبل الإرسال، كملف مسحوب من Outlook أو من ملف zip، يوقف رسالتك. وإذا تعذّرت قراءة ملف رغم ذلك، يُستبعد هذا الملف وحده وتخبرك Stella بذلك." },
        ],
      },
      cs: {
        title: "Přílohy, na které se můžete spolehnout",
        summary: "Soubory, které přiložíte, zůstanou v bezpečí až do odeslání, a když některý nejde přečíst, zbytek zprávy se stejně odešle.",
        highlights: [
          { title: "Přílohy, na které se můžete spolehnout", text: "Stella si každý soubor zkopíruje hned, jak ho přiložíte, takže soubor přesunutý nebo smazaný před odesláním, třeba přetažený z Outlooku nebo ze zipu, už zprávu nezastaví. Pokud soubor přesto nejde přečíst, vynechá se jen ten jeden a Stella vám to řekne." },
        ],
      },
      da: {
        title: "Vedhæftede filer, du kan regne med",
        summary: "Filer, du vedhæfter, bliver gemt sikkert, indtil du sender, og hvis én ikke kan læses, sendes resten af din besked alligevel.",
        highlights: [
          { title: "Vedhæftede filer, du kan regne med", text: "Stella gemmer en kopi af hver fil, i samme øjeblik du vedhæfter den, så en fil, der flyttes eller slettes, før du sender, fx en trukket fra Outlook eller en zip-fil, ikke længere stopper din besked. Kan en fil stadig ikke læses, udelades kun den, og Stella fortæller dig det." },
        ],
      },
      de: {
        title: "Anhänge, auf die Verlass ist",
        summary: "Dateien, die du anhängst, bleiben bis zum Senden sicher, und wenn eine nicht gelesen werden kann, geht der Rest deiner Nachricht trotzdem raus.",
        highlights: [
          { title: "Anhänge, auf die Verlass ist", text: "Stella legt von jeder Datei eine Kopie an, sobald du sie anhängst. Wird das Original vor dem Senden verschoben oder gelöscht, etwa eine aus Outlook oder einer ZIP-Datei gezogene Datei, hält das deine Nachricht nicht mehr auf. Lässt sich eine Datei trotzdem nicht lesen, bleibt nur diese weg, und Stella sagt dir Bescheid." },
        ],
      },
      el: {
        title: "Συνημμένα που μπορείτε να εμπιστευτείτε",
        summary: "Τα αρχεία που επισυνάπτετε φυλάσσονται με ασφάλεια μέχρι να στείλετε, και αν κάποιο δεν διαβάζεται, το υπόλοιπο μήνυμα στέλνεται κανονικά.",
        highlights: [
          { title: "Συνημμένα που μπορείτε να εμπιστευτείτε", text: "Η Stella κρατά αντίγραφο κάθε αρχείου τη στιγμή που το επισυνάπτετε, οπότε ένα αρχείο που μετακινείται ή διαγράφεται πριν στείλετε, όπως ένα που σύρατε από το Outlook ή από ένα zip, δεν σταματά πια το μήνυμά σας. Αν ένα αρχείο και πάλι δεν διαβάζεται, παραλείπεται μόνο αυτό και η Stella σας ενημερώνει." },
        ],
      },
      es: {
        title: "Archivos adjuntos en los que puedes confiar",
        summary: "Los archivos que adjuntas se guardan a salvo hasta que envías, y si uno no se puede leer, el resto de tu mensaje se envía igualmente.",
        highlights: [
          { title: "Archivos adjuntos en los que puedes confiar", text: "Stella guarda una copia de cada archivo en cuanto lo adjuntas, así que un archivo que se mueve o se borra antes de enviar, como uno arrastrado desde Outlook o un zip, ya no detiene tu mensaje. Si aun así un archivo no se puede leer, solo se deja fuera ese y Stella te lo dice." },
        ],
      },
      fi: {
        title: "Liitteet, joihin voi luottaa",
        summary: "Liittämäsi tiedostot pysyvät tallessa lähettämiseen asti, ja jos jotakin ei voi lukea, muu viesti lähtee silti.",
        highlights: [
          { title: "Liitteet, joihin voi luottaa", text: "Stella ottaa jokaisesta tiedostosta kopion heti, kun liität sen, joten ennen lähettämistä siirretty tai poistettu tiedosto, kuten Outlookista tai zip-tiedostosta vedetty, ei enää pysäytä viestiäsi. Jos tiedostoa ei silti voi lukea, vain se jätetään pois ja Stella kertoo siitä." },
        ],
      },
      fr: {
        title: "Des pièces jointes fiables",
        summary: "Les fichiers que vous joignez sont mis à l'abri jusqu'à l'envoi, et si l'un d'eux ne peut pas être lu, le reste de votre message part quand même.",
        highlights: [
          { title: "Des pièces jointes fiables", text: "Stella garde une copie de chaque fichier dès que vous le joignez : un fichier déplacé ou supprimé avant l'envoi, comme un fichier glissé depuis Outlook ou une archive zip, ne bloque plus votre message. Si un fichier reste illisible, seul celui-ci est laissé de côté et Stella vous le signale." },
        ],
      },
      he: {
        title: "קבצים מצורפים שאפשר לסמוך עליהם",
        summary: "קבצים שמצרפים נשמרים בבטחה עד השליחה, ואם אחד מהם לא ניתן לקריאה, שאר ההודעה נשלחת בכל זאת.",
        highlights: [
          { title: "קבצים מצורפים שאפשר לסמוך עליהם", text: "Stella שומרת עותק של כל קובץ ברגע שמצרפים אותו, כך שקובץ שהועבר או נמחק לפני השליחה, למשל קובץ שנגרר מ-Outlook או מקובץ zip, כבר לא עוצר את ההודעה. אם עדיין אי אפשר לקרוא קובץ, רק הוא נשאר בחוץ ו-Stella מספרת על כך." },
        ],
      },
      hi: {
        title: "अटैचमेंट जिन पर भरोसा किया जा सके",
        summary: "आप जो फ़ाइलें अटैच करते हैं वे भेजने तक सुरक्षित रहती हैं, और अगर कोई फ़ाइल पढ़ी न जा सके, तो भी आपका बाकी संदेश चला जाता है।",
        highlights: [
          { title: "अटैचमेंट जिन पर भरोसा किया जा सके", text: "Stella हर फ़ाइल अटैच करते ही उसकी एक कॉपी रख लेती है, इसलिए भेजने से पहले दूसरी जगह ले जाई गई या मिटाई गई फ़ाइल, जैसे Outlook या किसी zip से खींची गई फ़ाइल, अब आपके संदेश को नहीं रोकती। अगर कोई फ़ाइल फिर भी पढ़ी न जा सके, तो सिर्फ़ वही छोड़ी जाती है और Stella आपको बता देती है।" },
        ],
      },
      hu: {
        title: "Mellékletek, amelyekre számíthatsz",
        summary: "A csatolt fájlok biztonságban maradnak a küldésig, és ha valamelyik nem olvasható, az üzenet többi része akkor is elmegy.",
        highlights: [
          { title: "Mellékletek, amelyekre számíthatsz", text: "A Stella minden fájlról másolatot készít, amint csatolod, így ha az eredetit küldés előtt áthelyezik vagy törlik, például egy Outlookból vagy zip-fájlból áthúzott fájlt, az már nem akasztja meg az üzenetedet. Ha egy fájl mégsem olvasható, csak az marad ki, és a Stella szól róla." },
        ],
      },
      id: {
        title: "Lampiran yang bisa diandalkan",
        summary: "File yang Anda lampirkan disimpan aman sampai Anda mengirim, dan jika satu tidak bisa dibaca, sisa pesan Anda tetap terkirim.",
        highlights: [
          { title: "Lampiran yang bisa diandalkan", text: "Stella menyimpan salinan setiap file saat Anda melampirkannya, jadi file yang dipindahkan atau dihapus sebelum Anda mengirim, seperti yang diseret dari Outlook atau dari zip, tidak lagi menghentikan pesan Anda. Jika sebuah file tetap tidak bisa dibaca, hanya file itu yang ditinggalkan dan Stella memberi tahu Anda." },
        ],
      },
      it: {
        title: "Allegati su cui contare",
        summary: "I file che alleghi restano al sicuro fino all'invio, e se uno non si può leggere, il resto del messaggio parte comunque.",
        highlights: [
          { title: "Allegati su cui contare", text: "Stella conserva una copia di ogni file appena lo alleghi, così un file spostato o eliminato prima dell'invio, come uno trascinato da Outlook o da uno zip, non blocca più il messaggio. Se un file non si riesce comunque a leggere, viene escluso solo quello e Stella te lo dice." },
        ],
      },
      ja: {
        title: "添付ファイルが確実に届くように",
        summary: "添付したファイルは送信まで安全に保たれ、読み込めないファイルがあってもメッセージの残りはそのまま送られます。",
        highlights: [
          { title: "添付ファイルが確実に届くように", text: "Stella は添付した瞬間に各ファイルのコピーを保存するため、送信前に元のファイルが移動・削除されても（Outlook や zip からドラッグしたファイルなど）、メッセージが止まることはなくなりました。それでも読み込めないファイルがあれば、そのファイルだけを除いて送り、Stella がお知らせします。" },
        ],
      },
      ko: {
        title: "믿을 수 있는 첨부 파일",
        summary: "첨부한 파일은 보낼 때까지 안전하게 보관되고, 읽을 수 없는 파일이 있어도 나머지 메시지는 그대로 전송됩니다.",
        highlights: [
          { title: "믿을 수 있는 첨부 파일", text: "Stella는 파일을 첨부하는 순간 사본을 보관하므로, Outlook이나 zip에서 끌어온 파일처럼 보내기 전에 원본이 옮겨지거나 삭제되어도 더 이상 메시지가 막히지 않습니다. 그래도 읽을 수 없는 파일이 있으면 그 파일만 빼고 보내며 Stella가 알려 드립니다." },
        ],
      },
      nb: {
        title: "Vedlegg du kan stole på",
        summary: "Filer du legger ved, holdes trygt til du sender, og hvis én ikke kan leses, sendes resten av meldingen likevel.",
        highlights: [
          { title: "Vedlegg du kan stole på", text: "Stella tar en kopi av hver fil i det øyeblikket du legger den ved, så en fil som flyttes eller slettes før du sender, for eksempel en dratt fra Outlook eller en zip-fil, stopper ikke lenger meldingen din. Hvis en fil fortsatt ikke kan leses, utelates bare den, og Stella sier ifra." },
        ],
      },
      nl: {
        title: "Bijlagen waar je op kunt rekenen",
        summary: "Bestanden die je bijvoegt blijven veilig tot je verstuurt, en als er één niet gelezen kan worden, wordt de rest van je bericht toch verstuurd.",
        highlights: [
          { title: "Bijlagen waar je op kunt rekenen", text: "Stella bewaart een kopie van elk bestand zodra je het bijvoegt, dus een bestand dat vóór het versturen wordt verplaatst of verwijderd, zoals een bestand uit Outlook of een zip, houdt je bericht niet meer tegen. Kan een bestand toch niet worden gelezen, dan blijft alleen dat bestand weg en laat Stella het je weten." },
        ],
      },
      pl: {
        title: "Załączniki, na których można polegać",
        summary: "Pliki, które załączasz, są bezpieczne aż do wysłania, a jeśli któregoś nie da się odczytać, reszta wiadomości i tak zostanie wysłana.",
        highlights: [
          { title: "Załączniki, na których można polegać", text: "Stella zapisuje kopię każdego pliku w chwili załączenia, więc plik przeniesiony lub usunięty przed wysłaniem, na przykład przeciągnięty z Outlooka lub z archiwum zip, nie blokuje już wiadomości. Jeśli pliku nadal nie da się odczytać, pomijany jest tylko on, a Stella Cię o tym informuje." },
        ],
      },
      pt: {
        title: "Anexos em que você pode confiar",
        summary: "Os arquivos que você anexa ficam guardados até o envio, e se algum não puder ser lido, o resto da sua mensagem é enviado mesmo assim.",
        highlights: [
          { title: "Anexos em que você pode confiar", text: "A Stella guarda uma cópia de cada arquivo assim que você o anexa, então um arquivo movido ou apagado antes do envio, como um arrastado do Outlook ou de um zip, não impede mais sua mensagem. Se ainda assim um arquivo não puder ser lido, só ele fica de fora e a Stella avisa você." },
        ],
      },
      ro: {
        title: "Atașamente pe care te poți baza",
        summary: "Fișierele pe care le atașezi sunt păstrate în siguranță până la trimitere, iar dacă unul nu poate fi citit, restul mesajului pleacă oricum.",
        highlights: [
          { title: "Atașamente pe care te poți baza", text: "Stella păstrează o copie a fiecărui fișier chiar în momentul în care îl atașezi, așa că un fișier mutat sau șters înainte de trimitere, cum ar fi unul tras din Outlook sau dintr-o arhivă zip, nu îți mai oprește mesajul. Dacă un fișier tot nu poate fi citit, doar acela este lăsat deoparte, iar Stella îți spune." },
        ],
      },
      ru: {
        title: "Вложения, на которые можно положиться",
        summary: "Прикреплённые файлы надёжно сохраняются до отправки, а если какой-то из них не читается, остальное сообщение всё равно уходит.",
        highlights: [
          { title: "Вложения, на которые можно положиться", text: "Stella сохраняет копию каждого файла в момент прикрепления, поэтому файл, перемещённый или удалённый до отправки, например перетащенный из Outlook или из zip-архива, больше не останавливает сообщение. Если файл всё же не удаётся прочитать, пропускается только он, и Stella сообщает об этом." },
        ],
      },
      sv: {
        title: "Bilagor du kan lita på",
        summary: "Filer du bifogar hålls säkra tills du skickar, och om en inte kan läsas skickas resten av meddelandet ändå.",
        highlights: [
          { title: "Bilagor du kan lita på", text: "Stella sparar en kopia av varje fil i samma stund som du bifogar den, så en fil som flyttas eller raderas innan du skickar, till exempel en som dragits från Outlook eller en zip-fil, stoppar inte längre ditt meddelande. Om en fil ändå inte kan läsas utelämnas bara den, och Stella berättar det för dig." },
        ],
      },
      th: {
        title: "ไฟล์แนบที่ไว้ใจได้",
        summary: "ไฟล์ที่คุณแนบจะถูกเก็บไว้อย่างปลอดภัยจนกว่าจะส่ง และถ้ามีไฟล์ใดอ่านไม่ได้ ข้อความส่วนที่เหลือก็ยังส่งออกไปได้",
        highlights: [
          { title: "ไฟล์แนบที่ไว้ใจได้", text: "Stella จะเก็บสำเนาของแต่ละไฟล์ทันทีที่คุณแนบ ดังนั้นไฟล์ที่ถูกย้ายหรือลบก่อนส่ง เช่น ไฟล์ที่ลากมาจาก Outlook หรือจากไฟล์ zip จะไม่ทำให้ข้อความของคุณติดขัดอีกต่อไป ถ้ายังมีไฟล์ที่อ่านไม่ได้ จะเว้นไว้เฉพาะไฟล์นั้น และ Stella จะแจ้งให้คุณทราบ" },
        ],
      },
      tr: {
        title: "Güvenebileceğiniz ekler",
        summary: "Eklediğiniz dosyalar siz gönderene kadar güvende tutulur ve biri okunamazsa mesajınızın geri kalanı yine de gider.",
        highlights: [
          { title: "Güvenebileceğiniz ekler", text: "Stella her dosyanın bir kopyasını eklediğiniz anda saklar; böylece gönderimden önce taşınan ya da silinen bir dosya, örneğin Outlook'tan veya bir zip'ten sürüklenen bir dosya, artık mesajınızı durdurmaz. Bir dosya yine de okunamazsa yalnızca o dosya dışarıda kalır ve Stella size haber verir." },
        ],
      },
      vi: {
        title: "Tệp đính kèm đáng tin cậy",
        summary: "Các tệp bạn đính kèm được giữ an toàn cho đến khi gửi, và nếu một tệp không đọc được, phần còn lại của tin nhắn vẫn được gửi đi.",
        highlights: [
          { title: "Tệp đính kèm đáng tin cậy", text: "Stella lưu một bản sao của từng tệp ngay khi bạn đính kèm, nên một tệp bị di chuyển hoặc xóa trước khi gửi, như tệp kéo từ Outlook hay từ tệp zip, không còn làm tin nhắn của bạn bị dừng lại. Nếu một tệp vẫn không đọc được, chỉ tệp đó bị bỏ ra và Stella sẽ cho bạn biết." },
        ],
      },
      "zh-Hans": {
        title: "附件更可靠",
        summary: "你附加的文件会被妥善保存到发送为止；即使某个文件无法读取，消息的其余部分也会照常发出。",
        highlights: [
          { title: "附件更可靠", text: "Stella 会在你附加文件的那一刻保存一份副本，因此在发送前原文件被移动或删除（例如从 Outlook 或 zip 中拖入的文件），也不会再让消息发不出去。如果某个文件仍然无法读取，只会略过那一个，并由 Stella 告诉你。" },
        ],
      },
      "zh-Hant": {
        title: "附件更可靠",
        summary: "你附加的檔案會妥善保存到送出為止；即使某個檔案無法讀取，訊息的其餘部分也會照常送出。",
        highlights: [
          { title: "附件更可靠", text: "Stella 會在你附加檔案的當下保存一份副本，因此在送出前原檔案被移動或刪除（例如從 Outlook 或 zip 拖入的檔案），也不會再讓訊息送不出去。如果某個檔案仍然無法讀取，只會略過那一個，並由 Stella 告訴你。" },
        ],
      },
    },
  },
  {
    date: "2026-12-07",
    release: 94,
    at: "2026-12-07T23:09:12.000Z",
    title: "No input lag on Mac, and steadier everywhere",
    summary: "On a Mac, what you type and click shows up with no added delay, chat text holds still on scaled screens, Views use less memory, and two Windows problems are fixed.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      { title: "No input lag on Mac", text: "Typing, clicks and scrolling on a Mac show up on the very next frame, without the wait of up to 33 ms that used to sit in between." },
      { title: "Steadier chat text", text: "On screens with display scaling, chat text stays still while a reply comes in instead of shifting slightly." },
      { title: "Lighter Views", text: "Views give back most of the memory they used after a busy moment, and keep much smaller snapshots." },
      { title: "Windows fixes", text: "Stella no longer crashes on some Windows 11 graphics setups, and no sign-in window pops up when Stella syncs in the background." },
    ],
    translations: {
      ar: {
        title: "بلا تأخير في الإدخال على Mac، وثبات أكبر في كل مكان",
        summary: "على Mac يظهر ما تكتبه وتنقره دون أي تأخير إضافي، ويبقى نص المحادثة ثابتًا على الشاشات المكبَّرة، وتستهلك العروض ذاكرة أقل، وأُصلحت مشكلتان في Windows.",
        highlights: [
          { title: "بلا تأخير في الإدخال على Mac", text: "تظهر الكتابة والنقرات والتمرير على Mac في الإطار التالي مباشرةً، دون الانتظار الذي كان يصل إلى 33 مللي ثانية." },
          { title: "نص محادثة أكثر ثباتًا", text: "على الشاشات التي تستخدم تكبير العرض، يبقى نص المحادثة ثابتًا أثناء وصول الرد بدل أن يتحرك قليلًا." },
          { title: "عروض أخف", text: "تعيد العروض معظم الذاكرة التي استخدمتها بعد لحظات الضغط، وتحتفظ بلقطات أصغر بكثير." },
          { title: "إصلاحات Windows", text: "لم تعد Stella تتعطل مع بعض إعدادات الرسوميات في Windows 11، ولم تعد نافذة تسجيل دخول تظهر فجأة حين تجري Stella المزامنة في الخلفية." },
        ],
      },
      cs: {
        title: "Žádné zpoždění vstupu na Macu a víc stability všude",
        summary: "Na Macu se to, co píšete a na co klikáte, ukáže bez přidaného zpoždění, text chatu na škálovaných obrazovkách drží na místě, Zobrazení berou méně paměti a dvě potíže ve Windows jsou opravené.",
        highlights: [
          { title: "Žádné zpoždění vstupu na Macu", text: "Psaní, kliknutí a posouvání se na Macu ukážou hned v dalším snímku, bez čekání až 33 ms, které tam dřív bylo." },
          { title: "Klidnější text chatu", text: "Na obrazovkách se škálováním zůstává text chatu při přicházející odpovědi na místě a neposouvá se." },
          { title: "Lehčí Zobrazení", text: "Zobrazení po náročnější chvíli vrátí většinu paměti, kterou použila, a ukládají mnohem menší snímky." },
          { title: "Opravy pro Windows", text: "Stella už nepadá na některých grafických sestavách ve Windows 11 a při synchronizaci na pozadí už nevyskakuje okno pro přihlášení." },
        ],
      },
      da: {
        title: "Ingen inputforsinkelse på Mac og mere stabilt overalt",
        summary: "På en Mac vises det, du skriver og klikker på, uden ekstra forsinkelse, chattekst står stille på skalerede skærme, Visninger bruger mindre hukommelse, og to problemer i Windows er rettet.",
        highlights: [
          { title: "Ingen inputforsinkelse på Mac", text: "Skrivning, klik og rulning på en Mac vises allerede i næste billede, uden den ventetid på op til 33 ms, der før lå imellem." },
          { title: "Roligere chattekst", text: "På skærme med skalering står chatteksten stille, mens et svar kommer ind, i stedet for at flytte sig en smule." },
          { title: "Lettere Visninger", text: "Visninger giver det meste af den hukommelse tilbage, de brugte i et travlt øjeblik, og gemmer meget mindre øjebliksbilleder." },
          { title: "Rettelser til Windows", text: "Stella går ikke længere ned på visse grafikopsætninger i Windows 11, og der dukker ikke længere et login-vindue op, når Stella synkroniserer i baggrunden." },
        ],
      },
      de: {
        title: "Keine Eingabeverzögerung auf dem Mac, und überall stabiler",
        summary: "Auf dem Mac erscheint, was du tippst und klickst, ohne zusätzliche Verzögerung, Chattext bleibt auf skalierten Bildschirmen ruhig, Ansichten brauchen weniger Speicher, und zwei Windows-Probleme sind behoben.",
        highlights: [
          { title: "Keine Eingabeverzögerung auf dem Mac", text: "Tippen, Klicks und Scrollen erscheinen auf dem Mac schon im nächsten Bild, ohne die Wartezeit von bis zu 33 ms, die früher dazwischen lag." },
          { title: "Ruhigerer Chattext", text: "Auf Bildschirmen mit Skalierung bleibt der Chattext stehen, während eine Antwort eintrifft, statt leicht zu verrutschen." },
          { title: "Leichtere Ansichten", text: "Ansichten geben nach einem arbeitsreichen Moment den Großteil ihres Speichers zurück und halten viel kleinere Schnappschüsse." },
          { title: "Korrekturen für Windows", text: "Stella stürzt bei manchen Grafik-Konfigurationen unter Windows 11 nicht mehr ab, und beim Synchronisieren im Hintergrund springt kein Anmeldefenster mehr auf." },
        ],
      },
      el: {
        title: "Χωρίς καθυστέρηση εισόδου στο Mac, και πιο σταθερά παντού",
        summary: "Στο Mac ό,τι πληκτρολογείτε και πατάτε εμφανίζεται χωρίς πρόσθετη καθυστέρηση, το κείμενο της συνομιλίας μένει σταθερό σε οθόνες με κλιμάκωση, οι Προβολές χρησιμοποιούν λιγότερη μνήμη και διορθώθηκαν δύο προβλήματα στα Windows.",
        highlights: [
          { title: "Χωρίς καθυστέρηση εισόδου στο Mac", text: "Η πληκτρολόγηση, τα κλικ και η κύλιση στο Mac εμφανίζονται ήδη στο επόμενο καρέ, χωρίς την αναμονή έως 33 ms που υπήρχε πριν." },
          { title: "Πιο σταθερό κείμενο συνομιλίας", text: "Σε οθόνες με κλιμάκωση, το κείμενο της συνομιλίας μένει ακίνητο όσο έρχεται μια απάντηση, αντί να μετακινείται ελαφρά." },
          { title: "Πιο ελαφριές Προβολές", text: "Οι Προβολές επιστρέφουν το μεγαλύτερο μέρος της μνήμης που χρησιμοποίησαν μετά από μια απαιτητική στιγμή και κρατούν πολύ μικρότερα στιγμιότυπα." },
          { title: "Διορθώσεις για Windows", text: "Η Stella δεν κλείνει πια απρόσμενα σε ορισμένες ρυθμίσεις γραφικών των Windows 11, και δεν εμφανίζεται πια παράθυρο σύνδεσης όταν η Stella συγχρονίζει στο παρασκήνιο." },
        ],
      },
      es: {
        title: "Sin retraso al escribir en Mac, y más estable en todas partes",
        summary: "En un Mac, lo que escribes y pulsas aparece sin retraso añadido, el texto del chat se queda quieto en pantallas escaladas, las Vistas usan menos memoria y se corrigen dos problemas de Windows.",
        highlights: [
          { title: "Sin retraso al escribir en Mac", text: "Escribir, hacer clic y desplazarte en un Mac se ve ya en el siguiente fotograma, sin la espera de hasta 33 ms que había antes." },
          { title: "Texto del chat más estable", text: "En pantallas con escalado, el texto del chat se queda quieto mientras llega una respuesta en lugar de moverse un poco." },
          { title: "Vistas más ligeras", text: "Las Vistas devuelven casi toda la memoria que usaron tras un momento de mucho trabajo y guardan instantáneas mucho más pequeñas." },
          { title: "Correcciones en Windows", text: "Stella ya no se cierra con algunas configuraciones gráficas de Windows 11, y ya no aparece una ventana de inicio de sesión cuando Stella sincroniza en segundo plano." },
        ],
      },
      fi: {
        title: "Ei syöttöviivettä Macilla, ja vakaampaa kaikkialla",
        summary: "Macilla kirjoittamasi ja klikkaamasi näkyy ilman lisäviivettä, keskusteluteksti pysyy paikallaan skaalatuilla näytöillä, Näkymät käyttävät vähemmän muistia ja kaksi Windows-ongelmaa on korjattu.",
        highlights: [
          { title: "Ei syöttöviivettä Macilla", text: "Kirjoitus, klikkaukset ja vieritys näkyvät Macilla jo seuraavassa ruudussa ilman aiempaa enintään 33 ms:n odotusta." },
          { title: "Rauhallisempi keskusteluteksti", text: "Skaalausta käyttävillä näytöillä keskusteluteksti pysyy paikallaan vastauksen saapuessa eikä siirry hieman." },
          { title: "Kevyemmät Näkymät", text: "Näkymät palauttavat suurimman osan käyttämästään muistista kiireisen hetken jälkeen ja säilyttävät paljon pienempiä tilannevedoksia." },
          { title: "Korjauksia Windowsiin", text: "Stella ei enää kaadu joillakin Windows 11:n grafiikka-asetuksilla, eikä kirjautumisikkuna enää ponnahda esiin, kun Stella synkronoi taustalla." },
        ],
      },
      fr: {
        title: "Plus aucun délai de saisie sur Mac, et plus stable partout",
        summary: "Sur Mac, ce que vous tapez et cliquez s'affiche sans délai ajouté, le texte des conversations reste immobile sur les écrans mis à l'échelle, les Vues utilisent moins de mémoire et deux problèmes sous Windows sont corrigés.",
        highlights: [
          { title: "Plus aucun délai de saisie sur Mac", text: "La saisie, les clics et le défilement sur Mac s'affichent dès l'image suivante, sans l'attente de jusqu'à 33 ms qu'il y avait avant." },
          { title: "Un texte de conversation plus stable", text: "Sur les écrans mis à l'échelle, le texte de la conversation reste immobile pendant qu'une réponse arrive au lieu de bouger légèrement." },
          { title: "Des Vues plus légères", text: "Les Vues rendent l'essentiel de la mémoire utilisée après un moment chargé et conservent des instantanés bien plus petits." },
          { title: "Corrections pour Windows", text: "Stella ne plante plus avec certaines configurations graphiques de Windows 11, et aucune fenêtre de connexion ne s'ouvre plus quand Stella synchronise en arrière-plan." },
        ],
      },
      he: {
        title: "בלי השהיית קלט ב-Mac, ויציבות רבה יותר בכל מקום",
        summary: "ב-Mac מה שמקלידים ולוחצים מופיע בלי השהיה נוספת, טקסט השיחה נשאר יציב במסכים עם הגדלה, תצוגות צורכות פחות זיכרון, ושתי בעיות ב-Windows תוקנו.",
        highlights: [
          { title: "בלי השהיית קלט ב-Mac", text: "הקלדה, לחיצות וגלילה ב-Mac מופיעות כבר בפריים הבא, בלי ההמתנה של עד 33 אלפיות שנייה שהייתה קודם." },
          { title: "טקסט שיחה יציב יותר", text: "במסכים עם הגדלת תצוגה, טקסט השיחה נשאר במקומו בזמן שתשובה מגיעה, במקום לזוז מעט." },
          { title: "תצוגות קלות יותר", text: "תצוגות מחזירות את רוב הזיכרון שהשתמשו בו אחרי רגע עמוס, ושומרות תמונות מצב קטנות בהרבה." },
          { title: "תיקונים ל-Windows", text: "Stella כבר לא קורסת בחלק מהגדרות הגרפיקה של Windows 11, וחלון התחברות כבר לא קופץ כש-Stella מסנכרנת ברקע." },
        ],
      },
      hi: {
        title: "Mac पर इनपुट में कोई देरी नहीं, और हर जगह ज़्यादा स्थिर",
        summary: "Mac पर आप जो टाइप और क्लिक करते हैं वह बिना अतिरिक्त देरी के दिखता है, स्केल की गई स्क्रीन पर चैट का टेक्स्ट स्थिर रहता है, व्यू कम मेमोरी लेते हैं, और Windows की दो समस्याएँ ठीक हो गई हैं।",
        highlights: [
          { title: "Mac पर इनपुट में कोई देरी नहीं", text: "Mac पर टाइप करना, क्लिक और स्क्रॉल अब अगले ही फ़्रेम में दिखते हैं, पहले वाले 33 ms तक के इंतज़ार के बिना।" },
          { title: "ज़्यादा स्थिर चैट टेक्स्ट", text: "डिस्प्ले स्केलिंग वाली स्क्रीन पर जवाब आते समय चैट का टेक्स्ट हल्का-सा खिसकने के बजाय अपनी जगह पर रहता है।" },
          { title: "हल्के व्यू", text: "व्यू व्यस्त पल के बाद इस्तेमाल की गई ज़्यादातर मेमोरी लौटा देते हैं, और कहीं छोटे स्नैपशॉट रखते हैं।" },
          { title: "Windows के लिए सुधार", text: "Windows 11 की कुछ ग्राफ़िक्स सेटिंग्स पर Stella अब क्रैश नहीं होती, और Stella के बैकग्राउंड में सिंक करते समय अब कोई साइन-इन विंडो नहीं खुलती।" },
        ],
      },
      hu: {
        title: "Nincs bemeneti késés Macen, és minden stabilabb",
        summary: "Macen, amit begépelsz és amire kattintasz, plusz késés nélkül jelenik meg, a csevegés szövege nyugton marad a skálázott kijelzőkön, a Nézetek kevesebb memóriát használnak, és két Windows-hiba is javítva lett.",
        highlights: [
          { title: "Nincs bemeneti késés Macen", text: "A gépelés, a kattintás és a görgetés Macen már a következő képkockában megjelenik, a korábbi legfeljebb 33 ms-os várakozás nélkül." },
          { title: "Nyugodtabb csevegésszöveg", text: "Skálázást használó kijelzőkön a csevegés szövege a helyén marad, amíg megérkezik a válasz, ahelyett hogy kicsit elmozdulna." },
          { title: "Könnyebb Nézetek", text: "A Nézetek egy megterhelő pillanat után visszaadják a használt memória nagy részét, és sokkal kisebb pillanatképeket tárolnak." },
          { title: "Javítások Windowsra", text: "A Stella már nem omlik össze egyes Windows 11-es grafikus beállításokon, és nem ugrik fel bejelentkezési ablak, amikor a Stella a háttérben szinkronizál." },
        ],
      },
      id: {
        title: "Tanpa jeda input di Mac, dan lebih stabil di mana saja",
        summary: "Di Mac, yang Anda ketik dan klik muncul tanpa jeda tambahan, teks obrolan tetap diam di layar berskala, Tampilan memakai lebih sedikit memori, dan dua masalah di Windows sudah diperbaiki.",
        highlights: [
          { title: "Tanpa jeda input di Mac", text: "Mengetik, klik, dan menggulir di Mac langsung muncul di bingkai berikutnya, tanpa jeda hingga 33 ms seperti sebelumnya." },
          { title: "Teks obrolan lebih stabil", text: "Di layar dengan penskalaan tampilan, teks obrolan tetap di tempatnya saat balasan masuk, tidak sedikit bergeser." },
          { title: "Tampilan lebih ringan", text: "Tampilan mengembalikan sebagian besar memori yang dipakai setelah momen sibuk, dan menyimpan cuplikan yang jauh lebih kecil." },
          { title: "Perbaikan Windows", text: "Stella tidak lagi mogok pada beberapa pengaturan grafis Windows 11, dan jendela masuk tidak lagi muncul saat Stella menyinkronkan di latar belakang." },
        ],
      },
      it: {
        title: "Nessun ritardo di input su Mac, e più stabilità ovunque",
        summary: "Su Mac ciò che scrivi e clicchi appare senza ritardi aggiuntivi, il testo della chat resta fermo sugli schermi scalati, le Viste usano meno memoria e due problemi di Windows sono stati risolti.",
        highlights: [
          { title: "Nessun ritardo di input su Mac", text: "Digitazione, clic e scorrimento su Mac appaiono già al fotogramma successivo, senza l'attesa fino a 33 ms che c'era prima." },
          { title: "Testo della chat più stabile", text: "Sugli schermi con ridimensionamento, il testo della chat resta fermo mentre arriva una risposta invece di spostarsi leggermente." },
          { title: "Viste più leggere", text: "Le Viste restituiscono gran parte della memoria usata dopo un momento intenso e conservano istantanee molto più piccole." },
          { title: "Correzioni per Windows", text: "Stella non si chiude più in modo anomalo con alcune configurazioni grafiche di Windows 11, e non compare più una finestra di accesso quando Stella sincronizza in background." },
        ],
      },
      ja: {
        title: "Mac で入力の遅れがゼロに、そしてどこでもより安定",
        summary: "Mac では入力やクリックが余計な遅れなく表示され、拡大縮小された画面でもチャットの文字が揺れず、ビューのメモリ使用量が減り、Windows の問題が 2 つ修正されました。",
        highlights: [
          { title: "Mac で入力の遅れがゼロに", text: "Mac での入力、クリック、スクロールが次のフレームですぐに表示され、以前あった最大 33 ms の待ち時間がなくなりました。" },
          { title: "より安定したチャットの文字", text: "表示の拡大縮小を使っている画面でも、返信が届く間にチャットの文字が少しずれることがなくなりました。" },
          { title: "より軽いビュー", text: "ビューは負荷の高い場面のあとに使ったメモリのほとんどを返し、スナップショットもずっと小さくなりました。" },
          { title: "Windows の修正", text: "Windows 11 の一部のグラフィックス構成で Stella がクラッシュしなくなり、Stella がバックグラウンドで同期するときにサインイン画面が表示されることもなくなりました。" },
        ],
      },
      ko: {
        title: "Mac에서 입력 지연 없음, 어디서나 더 안정적으로",
        summary: "Mac에서 입력하고 클릭한 내용이 추가 지연 없이 표시되고, 배율이 적용된 화면에서도 채팅 텍스트가 흔들리지 않으며, 뷰의 메모리 사용량이 줄고, Windows 문제 두 가지가 해결되었습니다.",
        highlights: [
          { title: "Mac에서 입력 지연 없음", text: "Mac에서 입력, 클릭, 스크롤이 바로 다음 프레임에 표시되며, 예전에 있던 최대 33ms의 대기가 사라졌습니다." },
          { title: "더 안정적인 채팅 텍스트", text: "디스플레이 배율을 쓰는 화면에서도 답장이 들어오는 동안 채팅 텍스트가 살짝 움직이지 않고 제자리에 있습니다." },
          { title: "더 가벼운 뷰", text: "뷰는 바쁜 순간이 지나면 사용한 메모리 대부분을 돌려주고, 훨씬 작은 스냅숏을 보관합니다." },
          { title: "Windows 수정", text: "일부 Windows 11 그래픽 환경에서 Stella가 더 이상 비정상 종료되지 않으며, Stella가 백그라운드에서 동기화할 때 로그인 창이 뜨지 않습니다." },
        ],
      },
      nb: {
        title: "Ingen inndataforsinkelse på Mac, og stødigere overalt",
        summary: "På en Mac vises det du skriver og klikker på uten ekstra forsinkelse, chatteksten står stille på skalerte skjermer, Visninger bruker mindre minne, og to problemer i Windows er rettet.",
        highlights: [
          { title: "Ingen inndataforsinkelse på Mac", text: "Skriving, klikk og rulling på en Mac vises allerede i neste bilde, uten ventetiden på opptil 33 ms som lå imellom før." },
          { title: "Roligere chattekst", text: "På skjermer med skalering står chatteksten stille mens et svar kommer inn, i stedet for å flytte seg litt." },
          { title: "Lettere Visninger", text: "Visninger gir tilbake det meste av minnet de brukte etter et travelt øyeblikk, og tar vare på mye mindre øyeblikksbilder." },
          { title: "Rettelser for Windows", text: "Stella krasjer ikke lenger på enkelte grafikkoppsett i Windows 11, og det spretter ikke lenger opp et påloggingsvindu når Stella synkroniserer i bakgrunnen." },
        ],
      },
      nl: {
        title: "Geen invoervertraging op de Mac, en overal stabieler",
        summary: "Op een Mac verschijnt wat je typt en klikt zonder extra vertraging, chattekst blijft stil op geschaalde schermen, Weergaven gebruiken minder geheugen en twee problemen in Windows zijn opgelost.",
        highlights: [
          { title: "Geen invoervertraging op de Mac", text: "Typen, klikken en scrollen op een Mac verschijnen al in het volgende beeld, zonder de wachttijd van tot 33 ms die er eerst tussen zat." },
          { title: "Rustigere chattekst", text: "Op schermen met schaling blijft de chattekst stilstaan terwijl er een antwoord binnenkomt, in plaats van een beetje te verschuiven." },
          { title: "Lichtere Weergaven", text: "Weergaven geven na een druk moment het meeste geheugen terug dat ze gebruikten en bewaren veel kleinere momentopnamen." },
          { title: "Oplossingen voor Windows", text: "Stella crasht niet meer bij sommige grafische instellingen in Windows 11, en er springt geen aanmeldvenster meer open wanneer Stella op de achtergrond synchroniseert." },
        ],
      },
      pl: {
        title: "Bez opóźnień wprowadzania na Macu i stabilniej wszędzie",
        summary: "Na Macu to, co piszesz i klikasz, pojawia się bez dodatkowego opóźnienia, tekst czatu stoi w miejscu na skalowanych ekranach, Widoki zużywają mniej pamięci, a dwa problemy w systemie Windows zostały naprawione.",
        highlights: [
          { title: "Bez opóźnień wprowadzania na Macu", text: "Pisanie, kliknięcia i przewijanie na Macu pojawiają się już w następnej klatce, bez dawnego czekania do 33 ms." },
          { title: "Stabilniejszy tekst czatu", text: "Na ekranach ze skalowaniem tekst czatu pozostaje w miejscu, gdy napływa odpowiedź, zamiast lekko się przesuwać." },
          { title: "Lżejsze Widoki", text: "Widoki po intensywnej chwili oddają większość użytej pamięci i przechowują znacznie mniejsze migawki." },
          { title: "Poprawki dla Windows", text: "Stella nie zawiesza się już przy niektórych konfiguracjach graficznych Windows 11 i nie wyskakuje już okno logowania, gdy Stella synchronizuje w tle." },
        ],
      },
      pt: {
        title: "Sem atraso ao digitar no Mac, e mais estável em todo lugar",
        summary: "No Mac, o que você digita e clica aparece sem atraso extra, o texto do chat fica parado em telas com escala, as Visualizações usam menos memória e dois problemas do Windows foram corrigidos.",
        highlights: [
          { title: "Sem atraso ao digitar no Mac", text: "Digitação, cliques e rolagem no Mac aparecem já no quadro seguinte, sem a espera de até 33 ms que havia antes." },
          { title: "Texto do chat mais estável", text: "Em telas com escala de exibição, o texto do chat fica parado enquanto uma resposta chega, em vez de se mexer um pouco." },
          { title: "Visualizações mais leves", text: "As Visualizações devolvem a maior parte da memória que usaram depois de um momento intenso e guardam instantâneos bem menores." },
          { title: "Correções para Windows", text: "A Stella não trava mais em algumas configurações gráficas do Windows 11, e nenhuma janela de login aparece quando a Stella sincroniza em segundo plano." },
        ],
      },
      ro: {
        title: "Fără întârziere la introducere pe Mac și mai stabil peste tot",
        summary: "Pe Mac, ce tastezi și pe ce dai clic apare fără întârziere în plus, textul conversației stă pe loc pe ecranele scalate, Vizualizările folosesc mai puțină memorie, iar două probleme din Windows sunt rezolvate.",
        highlights: [
          { title: "Fără întârziere la introducere pe Mac", text: "Tastarea, clicurile și derularea pe Mac apar chiar în cadrul următor, fără așteptarea de până la 33 ms de dinainte." },
          { title: "Text de conversație mai stabil", text: "Pe ecranele cu scalare, textul conversației rămâne pe loc cât timp sosește un răspuns, în loc să se miște puțin." },
          { title: "Vizualizări mai ușoare", text: "Vizualizările dau înapoi cea mai mare parte din memoria folosită după un moment aglomerat și păstrează instantanee mult mai mici." },
          { title: "Remedieri pentru Windows", text: "Stella nu se mai blochează pe unele configurații grafice din Windows 11, iar o fereastră de conectare nu mai apare când Stella sincronizează în fundal." },
        ],
      },
      ru: {
        title: "Без задержки ввода на Mac и стабильнее везде",
        summary: "На Mac всё, что вы печатаете и нажимаете, появляется без лишней задержки, текст чата не дрожит на экранах с масштабированием, представления расходуют меньше памяти, а две проблемы в Windows исправлены.",
        highlights: [
          { title: "Без задержки ввода на Mac", text: "Набор текста, нажатия и прокрутка на Mac появляются уже в следующем кадре, без прежнего ожидания до 33 мс." },
          { title: "Более стабильный текст чата", text: "На экранах с масштабированием текст чата остаётся на месте, пока приходит ответ, и больше не смещается." },
          { title: "Более лёгкие представления", text: "После напряжённого момента представления возвращают бо́льшую часть использованной памяти и хранят гораздо меньшие снимки." },
          { title: "Исправления для Windows", text: "Stella больше не падает при некоторых графических настройках Windows 11, и при фоновой синхронизации больше не всплывает окно входа." },
        ],
      },
      sv: {
        title: "Ingen inmatningsfördröjning på Mac, och stabilare överallt",
        summary: "På en Mac syns det du skriver och klickar på utan extra fördröjning, chattexten står still på skalade skärmar, Vyer använder mindre minne och två problem i Windows är åtgärdade.",
        highlights: [
          { title: "Ingen inmatningsfördröjning på Mac", text: "Skrivande, klick och rullning på en Mac syns redan i nästa bildruta, utan den väntan på upp till 33 ms som fanns tidigare." },
          { title: "Lugnare chattext", text: "På skärmar med skalning står chattexten still medan ett svar kommer in, i stället för att flytta sig lite." },
          { title: "Lättare Vyer", text: "Vyer lämnar tillbaka det mesta av minnet de använde efter en intensiv stund och sparar mycket mindre ögonblicksbilder." },
          { title: "Korrigeringar för Windows", text: "Stella kraschar inte längre med vissa grafikinställningar i Windows 11, och inget inloggningsfönster dyker upp när Stella synkroniserar i bakgrunden." },
        ],
      },
      th: {
        title: "ไม่มีความหน่วงในการป้อนข้อมูลบน Mac และเสถียรขึ้นทุกที่",
        summary: "บน Mac สิ่งที่คุณพิมพ์และคลิกจะแสดงผลโดยไม่มีความหน่วงเพิ่ม ข้อความแชตนิ่งบนหน้าจอที่ปรับสเกล มุมมองใช้หน่วยความจำน้อยลง และแก้ปัญหาบน Windows สองข้อแล้ว",
        highlights: [
          { title: "ไม่มีความหน่วงในการป้อนข้อมูลบน Mac", text: "การพิมพ์ การคลิก และการเลื่อนบน Mac แสดงผลในเฟรมถัดไปทันที โดยไม่ต้องรอถึง 33 มิลลิวินาทีเหมือนเดิม" },
          { title: "ข้อความแชตนิ่งขึ้น", text: "บนหน้าจอที่ปรับสเกลการแสดงผล ข้อความแชตจะอยู่นิ่งระหว่างที่คำตอบเข้ามา แทนที่จะขยับเล็กน้อย" },
          { title: "มุมมองที่เบาลง", text: "มุมมองคืนหน่วยความจำส่วนใหญ่ที่ใช้ไปหลังช่วงที่ทำงานหนัก และเก็บสแนปช็อตที่เล็กลงมาก" },
          { title: "การแก้ไขสำหรับ Windows", text: "Stella ไม่ขัดข้องอีกต่อไปบนการตั้งค่ากราฟิกบางแบบของ Windows 11 และจะไม่มีหน้าต่างลงชื่อเข้าใช้เด้งขึ้นมาเมื่อ Stella ซิงค์อยู่เบื้องหลัง" },
        ],
      },
      tr: {
        title: "Mac'te giriş gecikmesi yok, her yerde daha kararlı",
        summary: "Mac'te yazdıklarınız ve tıkladıklarınız ek gecikme olmadan görünür, ölçeklenmiş ekranlarda sohbet metni yerinde durur, Görünümler daha az bellek kullanır ve Windows'taki iki sorun düzeltildi.",
        highlights: [
          { title: "Mac'te giriş gecikmesi yok", text: "Mac'te yazma, tıklama ve kaydırma hemen bir sonraki karede görünür; eskiden araya giren 33 ms'ye kadar bekleme artık yok." },
          { title: "Daha sakin sohbet metni", text: "Ekran ölçeklendirmesi kullanan ekranlarda, yanıt gelirken sohbet metni hafifçe kaymak yerine yerinde kalır." },
          { title: "Daha hafif Görünümler", text: "Görünümler yoğun bir anın ardından kullandıkları belleğin çoğunu geri verir ve çok daha küçük anlık görüntüler tutar." },
          { title: "Windows düzeltmeleri", text: "Stella bazı Windows 11 grafik yapılandırmalarında artık çökmüyor ve Stella arka planda eşitleme yaparken artık bir oturum açma penceresi açılmıyor." },
        ],
      },
      vi: {
        title: "Không còn độ trễ nhập liệu trên Mac, ổn định hơn ở mọi nơi",
        summary: "Trên Mac, những gì bạn gõ và nhấp hiện ra mà không có độ trễ thêm, chữ trong cuộc trò chuyện đứng yên trên màn hình có tỉ lệ thu phóng, Chế độ xem dùng ít bộ nhớ hơn và hai sự cố trên Windows đã được khắc phục.",
        highlights: [
          { title: "Không còn độ trễ nhập liệu trên Mac", text: "Gõ phím, nhấp chuột và cuộn trên Mac hiện ra ngay ở khung hình kế tiếp, không còn phải chờ tới 33 ms như trước." },
          { title: "Chữ trò chuyện ổn định hơn", text: "Trên màn hình có tỉ lệ thu phóng, chữ trong cuộc trò chuyện đứng yên trong lúc câu trả lời đến thay vì xê dịch nhẹ." },
          { title: "Chế độ xem nhẹ hơn", text: "Chế độ xem trả lại phần lớn bộ nhớ đã dùng sau những lúc bận rộn và giữ ảnh chụp nhanh nhỏ hơn nhiều." },
          { title: "Sửa lỗi trên Windows", text: "Stella không còn bị dừng đột ngột trên một số cấu hình đồ họa của Windows 11, và cửa sổ đăng nhập không còn bật lên khi Stella đồng bộ ở chế độ nền." },
        ],
      },
      "zh-Hans": {
        title: "Mac 上输入零延迟，处处更稳定",
        summary: "在 Mac 上，你输入和点击的内容会立即显示，没有额外延迟；在缩放的屏幕上聊天文字保持稳定；视图占用更少内存；还修复了 Windows 上的两个问题。",
        highlights: [
          { title: "Mac 上输入零延迟", text: "在 Mac 上打字、点击和滚动会在下一帧立即显示，不再有过去最多 33 毫秒的等待。" },
          { title: "更稳定的聊天文字", text: "在使用显示缩放的屏幕上，回复传入时聊天文字会保持不动，不再轻微移动。" },
          { title: "更轻量的视图", text: "视图在繁忙过后会归还大部分用过的内存，保存的快照也小得多。" },
          { title: "Windows 修复", text: "Stella 在某些 Windows 11 图形配置上不再崩溃，后台同步时也不会再弹出登录窗口。" },
        ],
      },
      "zh-Hant": {
        title: "Mac 上輸入零延遲，處處更穩定",
        summary: "在 Mac 上，你輸入和點按的內容會立即顯示，沒有額外延遲；在縮放的螢幕上聊天文字保持穩定；檢視佔用更少記憶體；並修正了 Windows 上的兩個問題。",
        highlights: [
          { title: "Mac 上輸入零延遲", text: "在 Mac 上打字、點按和捲動會在下一個畫格立即顯示，不再有過去最多 33 毫秒的等待。" },
          { title: "更穩定的聊天文字", text: "在使用顯示縮放的螢幕上，回覆傳入時聊天文字會保持不動，不再輕微移動。" },
          { title: "更輕巧的檢視", text: "檢視在忙碌過後會歸還大部分用過的記憶體，儲存的快照也小得多。" },
          { title: "Windows 修正", text: "Stella 在某些 Windows 11 圖形設定上不再當機，背景同步時也不會再跳出登入視窗。" },
        ],
      },
    },
  },  {
    date: "2026-12-07",
    release: 93,
    at: "2026-12-07T21:38:00.000Z",
    title: "Steadier chats and calmer Views",
    summary: "Your chat stays on screen after a long sleep, and a View that runs into trouble shows a short, plain message instead of a technical error.",
    tags: ["Fixes"],
    highlights: [
      { title: "Chats stay on screen after a long sleep", text: "When your computer wakes after a long time away, the chat you had open stays put while Stella catches up, instead of going blank." },
      { title: "Calmer Views", text: "If a View runs into a problem, you see a short, plain message with a way to reload it instead of a technical error." },
    ],
    translations: {
      ar: {
        title: "محادثات أكثر ثباتًا وعروض أهدأ",
        summary: "تبقى محادثتك على الشاشة بعد سكون طويل، وحين يواجه أحد العروض مشكلة تظهر رسالة قصيرة وواضحة بدل خطأ تقني.",
        highlights: [
          { title: "المحادثات تبقى على الشاشة بعد سكون طويل", text: "حين يستيقظ حاسوبك بعد غياب طويل، تبقى المحادثة المفتوحة في مكانها بينما تلحق Stella بما فاتها، بدل أن تصبح فارغة." },
          { title: "عروض أهدأ", text: "إذا واجه أحد العروض مشكلة، تظهر لك رسالة قصيرة وواضحة مع طريقة لإعادة تحميله بدل خطأ تقني." },
        ],
      },
      cs: {
        title: "Stabilnější chaty a klidnější Zobrazení",
        summary: "Váš chat zůstane na obrazovce i po dlouhém spánku a Zobrazení, které narazí na potíž, ukáže krátkou srozumitelnou zprávu místo technické chyby.",
        highlights: [
          { title: "Chaty zůstanou na obrazovce i po dlouhém spánku", text: "Když se počítač probudí po dlouhé době, otevřený chat zůstane na místě, zatímco Stella dohání zmeškané, a nezmizí." },
          { title: "Klidnější Zobrazení", text: "Když Zobrazení narazí na problém, uvidíte krátkou srozumitelnou zprávu s možností ho znovu načíst místo technické chyby." },
        ],
      },
      da: {
        title: "Mere stabile chats og roligere Visninger",
        summary: "Din chat bliver på skærmen efter en lang dvale, og en Visning, der løber ind i problemer, viser en kort, enkel besked i stedet for en teknisk fejl.",
        highlights: [
          { title: "Chats bliver på skærmen efter en lang dvale", text: "Når din computer vågner efter lang tid, bliver den åbne chat stående, mens Stella indhenter det forsømte, i stedet for at blive tom." },
          { title: "Roligere Visninger", text: "Hvis en Visning løber ind i et problem, ser du en kort, enkel besked med mulighed for at genindlæse den i stedet for en teknisk fejl." },
        ],
      },
      de: {
        title: "Stabilere Chats und ruhigere Ansichten",
        summary: "Dein Chat bleibt nach langem Ruhezustand auf dem Bildschirm, und eine Ansicht mit einem Problem zeigt eine kurze, verständliche Meldung statt eines technischen Fehlers.",
        highlights: [
          { title: "Chats bleiben nach langem Ruhezustand sichtbar", text: "Wenn dein Computer nach langer Zeit aufwacht, bleibt der offene Chat stehen, während Stella aufholt, statt leer zu werden." },
          { title: "Ruhigere Ansichten", text: "Wenn eine Ansicht auf ein Problem stößt, siehst du eine kurze, verständliche Meldung mit der Möglichkeit, sie neu zu laden, statt eines technischen Fehlers." },
        ],
      },
      el: {
        title: "Πιο σταθερές συνομιλίες και πιο ήρεμες Προβολές",
        summary: "Η συνομιλία σας μένει στην οθόνη μετά από μεγάλη αναστολή, και μια Προβολή που αντιμετωπίζει πρόβλημα δείχνει ένα σύντομο, απλό μήνυμα αντί για τεχνικό σφάλμα.",
        highlights: [
          { title: "Οι συνομιλίες μένουν στην οθόνη μετά από μεγάλη αναστολή", text: "Όταν ο υπολογιστής σας ξυπνά μετά από πολύ καιρό, η ανοιχτή συνομιλία μένει στη θέση της όσο η Stella ενημερώνεται, αντί να αδειάζει." },
          { title: "Πιο ήρεμες Προβολές", text: "Αν μια Προβολή αντιμετωπίσει πρόβλημα, βλέπετε ένα σύντομο, απλό μήνυμα με τρόπο να τη φορτώσετε ξανά αντί για τεχνικό σφάλμα." },
        ],
      },
      es: {
        title: "Chats más estables y Vistas más tranquilas",
        summary: "Tu chat se queda en pantalla tras una suspensión larga, y una Vista que tiene un problema muestra un mensaje breve y claro en lugar de un error técnico.",
        highlights: [
          { title: "Los chats se quedan en pantalla tras una suspensión larga", text: "Cuando tu ordenador despierta después de mucho tiempo, el chat que tenías abierto se queda en su sitio mientras Stella se pone al día, en lugar de quedarse en blanco." },
          { title: "Vistas más tranquilas", text: "Si una Vista tiene un problema, ves un mensaje breve y claro con una forma de recargarla en lugar de un error técnico." },
        ],
      },
      fi: {
        title: "Vakaammat keskustelut ja rauhallisemmat Näkymät",
        summary: "Keskustelusi pysyy näytöllä pitkän lepotilan jälkeen, ja ongelmiin törmäävä Näkymä näyttää lyhyen, selkeän viestin teknisen virheen sijaan.",
        highlights: [
          { title: "Keskustelut pysyvät näytöllä pitkän lepotilan jälkeen", text: "Kun tietokone herää pitkän tauon jälkeen, avoinna ollut keskustelu pysyy paikallaan sillä aikaa, kun Stella ottaa kiinni, eikä tyhjene." },
          { title: "Rauhallisemmat Näkymät", text: "Jos Näkymä kohtaa ongelman, näet lyhyen, selkeän viestin ja tavan ladata se uudelleen teknisen virheen sijaan." },
        ],
      },
      fr: {
        title: "Des conversations plus stables et des Vues plus sereines",
        summary: "Votre conversation reste à l'écran après une longue veille, et une Vue qui rencontre un problème affiche un message court et clair au lieu d'une erreur technique.",
        highlights: [
          { title: "Les conversations restent à l'écran après une longue veille", text: "Quand votre ordinateur se réveille après une longue absence, la conversation ouverte reste en place pendant que Stella rattrape son retard, au lieu de devenir vide." },
          { title: "Des Vues plus sereines", text: "Si une Vue rencontre un problème, vous voyez un message court et clair avec un moyen de la recharger au lieu d'une erreur technique." },
        ],
      },
      he: {
        title: "שיחות יציבות יותר ותצוגות רגועות יותר",
        summary: "השיחה שלך נשארת על המסך אחרי שינה ארוכה, ותצוגה שנתקלת בבעיה מציגה הודעה קצרה ופשוטה במקום שגיאה טכנית.",
        highlights: [
          { title: "שיחות נשארות על המסך אחרי שינה ארוכה", text: "כשהמחשב מתעורר אחרי זמן רב, השיחה שהייתה פתוחה נשארת במקומה בזמן ש-Stella משלימה את מה שפספסה, במקום להתרוקן." },
          { title: "תצוגות רגועות יותר", text: "אם תצוגה נתקלת בבעיה, תופיע הודעה קצרה ופשוטה עם אפשרות לטעון אותה מחדש במקום שגיאה טכנית." },
        ],
      },
      hi: {
        title: "ज़्यादा स्थिर चैट और शांत व्यू",
        summary: "लंबी स्लीप के बाद भी आपकी चैट स्क्रीन पर बनी रहती है, और किसी व्यू में दिक्कत आने पर तकनीकी त्रुटि की जगह एक छोटा, सरल संदेश दिखता है।",
        highlights: [
          { title: "लंबी स्लीप के बाद भी चैट स्क्रीन पर रहती है", text: "जब आपका कंप्यूटर लंबे समय बाद जागता है, तो खुली हुई चैट अपनी जगह बनी रहती है जबकि Stella छूटी हुई बातें पकड़ती है, वह खाली नहीं होती।" },
          { title: "शांत व्यू", text: "अगर किसी व्यू में कोई दिक्कत आती है, तो तकनीकी त्रुटि की जगह आपको एक छोटा, सरल संदेश और उसे फिर से लोड करने का तरीका दिखता है।" },
        ],
      },
      hu: {
        title: "Stabilabb csevegések és nyugodtabb Nézetek",
        summary: "A csevegés hosszú alvás után is a képernyőn marad, és egy hibába futó Nézet technikai hiba helyett rövid, érthető üzenetet mutat.",
        highlights: [
          { title: "A csevegések hosszú alvás után is a képernyőn maradnak", text: "Amikor a számítógép hosszú idő után felébred, a megnyitott csevegés a helyén marad, amíg Stella behozza a lemaradást, ahelyett hogy kiürülne." },
          { title: "Nyugodtabb Nézetek", text: "Ha egy Nézet hibába fut, technikai hiba helyett rövid, érthető üzenetet látsz, és újra is töltheted." },
        ],
      },
      id: {
        title: "Obrolan lebih stabil dan Tampilan lebih tenang",
        summary: "Obrolan Anda tetap di layar setelah tidur lama, dan Tampilan yang mengalami masalah menampilkan pesan singkat yang jelas, bukan galat teknis.",
        highlights: [
          { title: "Obrolan tetap di layar setelah tidur lama", text: "Saat komputer Anda bangun setelah lama ditinggal, obrolan yang terbuka tetap di tempatnya selagi Stella menyusul, tidak menjadi kosong." },
          { title: "Tampilan lebih tenang", text: "Jika sebuah Tampilan mengalami masalah, Anda melihat pesan singkat yang jelas beserta cara memuatnya ulang, bukan galat teknis." },
        ],
      },
      it: {
        title: "Chat più stabili e Viste più tranquille",
        summary: "La chat resta sullo schermo dopo una lunga sospensione, e una Vista che incontra un problema mostra un messaggio breve e chiaro invece di un errore tecnico.",
        highlights: [
          { title: "Le chat restano sullo schermo dopo una lunga sospensione", text: "Quando il computer si riattiva dopo tanto tempo, la chat aperta resta al suo posto mentre Stella si rimette in pari, invece di svuotarsi." },
          { title: "Viste più tranquille", text: "Se una Vista incontra un problema, vedi un messaggio breve e chiaro con un modo per ricaricarla invece di un errore tecnico." },
        ],
      },
      ja: {
        title: "より安定したチャットと、落ち着いたビュー",
        summary: "長いスリープの後もチャットが画面に残り、問題が起きたビューには技術的なエラーではなく短くわかりやすいメッセージが表示されます。",
        highlights: [
          { title: "長いスリープの後もチャットが画面に残ります", text: "しばらくぶりにコンピューターが復帰しても、開いていたチャットは空にならず、Stella が追いつく間もそのまま表示されます。" },
          { title: "落ち着いたビュー", text: "ビューで問題が起きたときは、技術的なエラーではなく、短くわかりやすいメッセージと再読み込みの方法が表示されます。" },
        ],
      },
      ko: {
        title: "더 안정적인 채팅, 더 차분한 뷰",
        summary: "오랜 절전 후에도 채팅이 화면에 그대로 남고, 문제가 생긴 뷰는 기술적인 오류 대신 짧고 쉬운 메시지를 보여 줍니다.",
        highlights: [
          { title: "오랜 절전 후에도 채팅이 화면에 남습니다", text: "컴퓨터가 오랜만에 깨어나도 열려 있던 채팅이 비지 않고, Stella가 밀린 내용을 따라잡는 동안 그대로 남아 있습니다." },
          { title: "더 차분한 뷰", text: "뷰에 문제가 생기면 기술적인 오류 대신 짧고 쉬운 메시지와 다시 불러오는 방법이 표시됩니다." },
        ],
      },
      nb: {
        title: "Stødigere chatter og roligere Visninger",
        summary: "Chatten din blir værende på skjermen etter lang dvale, og en Visning som får problemer viser en kort, enkel melding i stedet for en teknisk feil.",
        highlights: [
          { title: "Chatter blir på skjermen etter lang dvale", text: "Når datamaskinen våkner etter lang tid, blir den åpne chatten stående mens Stella tar igjen det den har gått glipp av, i stedet for å bli tom." },
          { title: "Roligere Visninger", text: "Hvis en Visning får et problem, ser du en kort, enkel melding med mulighet til å laste den inn på nytt i stedet for en teknisk feil." },
        ],
      },
      nl: {
        title: "Stabielere chats en rustigere Weergaven",
        summary: "Je chat blijft op het scherm na een lange slaapstand, en een Weergave die tegen een probleem aanloopt toont een korte, duidelijke melding in plaats van een technische fout.",
        highlights: [
          { title: "Chats blijven op het scherm na een lange slaapstand", text: "Als je computer na lange tijd ontwaakt, blijft de geopende chat staan terwijl Stella bijwerkt, in plaats van leeg te worden." },
          { title: "Rustigere Weergaven", text: "Loopt een Weergave tegen een probleem aan, dan zie je een korte, duidelijke melding met een manier om hem opnieuw te laden in plaats van een technische fout." },
        ],
      },
      pl: {
        title: "Stabilniejsze czaty i spokojniejsze Widoki",
        summary: "Czat zostaje na ekranie po długim uśpieniu, a Widok, który napotka problem, pokazuje krótki, zrozumiały komunikat zamiast błędu technicznego.",
        highlights: [
          { title: "Czaty zostają na ekranie po długim uśpieniu", text: "Gdy komputer budzi się po długiej przerwie, otwarty czat zostaje na miejscu, a Stella w tym czasie nadrabia zaległości, zamiast znikać." },
          { title: "Spokojniejsze Widoki", text: "Jeśli Widok napotka problem, zobaczysz krótki, zrozumiały komunikat z możliwością ponownego wczytania zamiast błędu technicznego." },
        ],
      },
      pt: {
        title: "Chats mais estáveis e Visualizações mais tranquilas",
        summary: "Seu chat continua na tela depois de uma longa suspensão, e uma Visualização com problema mostra uma mensagem curta e clara em vez de um erro técnico.",
        highlights: [
          { title: "Os chats continuam na tela depois de uma longa suspensão", text: "Quando o computador desperta depois de muito tempo, o chat aberto fica no lugar enquanto a Stella se atualiza, em vez de ficar em branco." },
          { title: "Visualizações mais tranquilas", text: "Se uma Visualização tiver um problema, você vê uma mensagem curta e clara com uma forma de recarregá-la em vez de um erro técnico." },
        ],
      },
      ro: {
        title: "Conversații mai stabile și Vizualizări mai liniștite",
        summary: "Conversația rămâne pe ecran după un somn lung, iar o Vizualizare care întâmpină o problemă afișează un mesaj scurt și clar în locul unei erori tehnice.",
        highlights: [
          { title: "Conversațiile rămân pe ecran după un somn lung", text: "Când calculatorul se trezește după mult timp, conversația deschisă rămâne pe loc cât timp Stella recuperează, în loc să se golească." },
          { title: "Vizualizări mai liniștite", text: "Dacă o Vizualizare întâmpină o problemă, vezi un mesaj scurt și clar, cu o modalitate de a o reîncărca, în locul unei erori tehnice." },
        ],
      },
      ru: {
        title: "Более стабильные чаты и спокойные представления",
        summary: "Чат остаётся на экране после долгого сна, а представление, столкнувшееся с проблемой, показывает короткое понятное сообщение вместо технической ошибки.",
        highlights: [
          { title: "Чаты остаются на экране после долгого сна", text: "Когда компьютер просыпается после долгого перерыва, открытый чат остаётся на месте, пока Stella наверстывает упущенное, и не становится пустым." },
          { title: "Спокойные представления", text: "Если в представлении что-то пошло не так, вы увидите короткое понятное сообщение и сможете перезагрузить его — вместо технической ошибки." },
        ],
      },
      sv: {
        title: "Stabilare chattar och lugnare Vyer",
        summary: "Din chatt stannar kvar på skärmen efter långt viloläge, och en Vy som stöter på problem visar ett kort, tydligt meddelande i stället för ett tekniskt fel.",
        highlights: [
          { title: "Chattar stannar kvar efter långt viloläge", text: "När datorn vaknar efter lång tid stannar den öppna chatten kvar medan Stella kommer ikapp, i stället för att bli tom." },
          { title: "Lugnare Vyer", text: "Om en Vy stöter på ett problem ser du ett kort, tydligt meddelande med ett sätt att läsa in den igen i stället för ett tekniskt fel." },
        ],
      },
      th: {
        title: "แชตเสถียรขึ้น และมุมมองที่สงบขึ้น",
        summary: "แชตของคุณยังอยู่บนหน้าจอหลังพักเครื่องเป็นเวลานาน และมุมมองที่เจอปัญหาจะแสดงข้อความสั้น ๆ ที่เข้าใจง่ายแทนข้อผิดพลาดทางเทคนิค",
        highlights: [
          { title: "แชตยังอยู่บนหน้าจอหลังพักเครื่องนาน", text: "เมื่อคอมพิวเตอร์ตื่นหลังจากห่างไปนาน แชตที่เปิดอยู่จะยังอยู่ที่เดิมระหว่างที่ Stella ตามข้อมูลให้ทัน แทนที่จะว่างเปล่า" },
          { title: "มุมมองที่สงบขึ้น", text: "หากมุมมองเจอปัญหา คุณจะเห็นข้อความสั้น ๆ ที่เข้าใจง่ายพร้อมวิธีโหลดใหม่ แทนข้อผิดพลาดทางเทคนิค" },
        ],
      },
      tr: {
        title: "Daha kararlı sohbetler ve daha sakin Görünümler",
        summary: "Sohbetiniz uzun bir uykudan sonra ekranda kalır ve sorun yaşayan bir Görünüm teknik bir hata yerine kısa, anlaşılır bir mesaj gösterir.",
        highlights: [
          { title: "Sohbetler uzun bir uykudan sonra ekranda kalır", text: "Bilgisayarınız uzun bir aradan sonra uyandığında, açık sohbet boşalmak yerine Stella eksikleri tamamlarken yerinde kalır." },
          { title: "Daha sakin Görünümler", text: "Bir Görünüm sorunla karşılaşırsa, teknik bir hata yerine kısa, anlaşılır bir mesaj ve onu yeniden yükleme seçeneği görürsünüz." },
        ],
      },
      vi: {
        title: "Cuộc trò chuyện ổn định hơn, Chế độ xem nhẹ nhàng hơn",
        summary: "Cuộc trò chuyện vẫn ở trên màn hình sau khi máy ngủ lâu, và Chế độ xem gặp sự cố sẽ hiện một thông báo ngắn, dễ hiểu thay vì lỗi kỹ thuật.",
        highlights: [
          { title: "Cuộc trò chuyện vẫn ở trên màn hình sau khi ngủ lâu", text: "Khi máy tính thức dậy sau thời gian dài, cuộc trò chuyện đang mở vẫn giữ nguyên trong lúc Stella cập nhật, thay vì trống trơn." },
          { title: "Chế độ xem nhẹ nhàng hơn", text: "Nếu một Chế độ xem gặp sự cố, bạn sẽ thấy một thông báo ngắn, dễ hiểu kèm cách tải lại thay vì lỗi kỹ thuật." },
        ],
      },
      "zh-Hans": {
        title: "更稳定的聊天，更安静的视图",
        summary: "长时间休眠后聊天仍留在屏幕上，视图出现问题时会显示一条简短易懂的提示，而不是技术错误。",
        highlights: [
          { title: "长时间休眠后聊天仍留在屏幕上", text: "电脑在长时间离开后唤醒时，打开的聊天会保持原样，Stella 在后台补上进度，不会变成空白。" },
          { title: "更安静的视图", text: "视图出现问题时，你会看到一条简短易懂的提示和重新加载的方法，而不是技术错误。" },
        ],
      },
      "zh-Hant": {
        title: "更穩定的聊天，更安靜的檢視",
        summary: "長時間休眠後聊天仍留在螢幕上，檢視出現問題時會顯示一則簡短易懂的提示，而不是技術錯誤。",
        highlights: [
          { title: "長時間休眠後聊天仍留在螢幕上", text: "電腦在長時間離開後喚醒時，開啟的聊天會保持原樣，Stella 在背景補上進度，不會變成空白。" },
          { title: "更安靜的檢視", text: "檢視出現問題時，你會看到一則簡短易懂的提示和重新載入的方法，而不是技術錯誤。" },
        ],
      },
    },
  },  {
    date: "2026-12-07",
    release: 92,
    at: "2026-12-07T09:33:41.000Z",
    title: "Post-quantum security, and faster everywhere",
    summary: "Stella's encryption now protects you against future quantum computers, syncing, search, typing and scrolling are faster, and your Apps and Views sit in one clean bar under the message box.",
    tags: ["New", "Improvements", "Fixes"],
    demos: [
      { id: "post-quantum", label: "Post-quantum encryption is live: your account, saved logins and the links between your devices are protected against future quantum computers." },
    ],
    highlights: [
      { title: "Post-quantum security is live", text: "Your account, saved logins and the links between your devices are now protected against future quantum computers. There's nothing to set up: it's already on.", demo: "post-quantum" },
      { title: "Faster everywhere", text: "Syncing, your Drive, search, typing and scrolling are all quicker, and long chats stay smooth." },
      { title: "Apps and Views in one clean bar", text: "Files, Views, Search, Email, Music and your Apps sit in one row under the message box. When the row fills up, the rest are one click away." },
      { title: "A simpler Share menu", text: "Share a View, page or Drive file from one button: copy the link, open it in your browser, or stop sharing." },
      { title: "Apps, Views and Files kept apart", text: "In the viewer, Apps, Views and Files each get their own strip, and every tile shows its name." },
      { title: "A crisper look", text: "Light mode's glass stands out clearly on white, and Views and charts get bolder headings and Stella's own colours." },
      "Bug fixes and reliability improvements.",
    ],
    translations: {
      ar: {
        title: "أمان ما بعد الكم، وسرعة في كل مكان",
        summary: "أصبح تشفير Stella يحميك من حواسيب الكم المستقبلية، وصارت المزامنة والبحث والكتابة والتمرير أسرع، وتجتمع تطبيقاتك وعروضك في شريط واحد مرتب أسفل مربع الرسالة.",
        highlights: [
          { title: "أمان ما بعد الكم مفعّل الآن", text: "حسابك وبيانات تسجيل الدخول المحفوظة والروابط بين أجهزتك محمية الآن من حواسيب الكم المستقبلية. لا حاجة لأي إعداد: إنه مفعّل بالفعل.", demo: "post-quantum" },
          { title: "أسرع في كل مكان", text: "المزامنة وDrive والبحث والكتابة والتمرير كلها أسرع، وتبقى المحادثات الطويلة سلسة." },
          { title: "التطبيقات والعروض في شريط واحد", text: "الملفات والعروض والبحث والبريد والموسيقى وتطبيقاتك في صف واحد أسفل مربع الرسالة. وحين يمتلئ الصف، يكون الباقي على بُعد نقرة." },
          { title: "قائمة مشاركة أبسط", text: "شارك عرضًا أو صفحة أو ملفًا من Drive بزر واحد: انسخ الرابط، أو افتحه في المتصفح، أو أوقف المشاركة." },
          { title: "التطبيقات والعروض والملفات منفصلة", text: "في العارض، لكل من التطبيقات والعروض والملفات شريطه الخاص، وتعرض كل بطاقة اسمها." },
          { title: "مظهر أوضح", text: "يظهر الزجاج في الوضع الفاتح بوضوح فوق الأبيض، وتحصل العروض والمخططات على عناوين أبرز وألوان Stella الخاصة." },
          "إصلاحات للأخطاء وتحسينات في الموثوقية.",
        ],
      },
      cs: {
        title: "Postkvantová bezpečnost a rychlost všude",
        summary: "Šifrování Stelly vás nyní chrání před budoucími kvantovými počítači, synchronizace, hledání, psaní i posouvání jsou rychlejší a vaše aplikace a Zobrazení jsou v jedné čisté liště pod polem zprávy.",
        highlights: [
          { title: "Postkvantová bezpečnost je zapnutá", text: "Váš účet, uložená přihlášení a spojení mezi vašimi zařízeními jsou nyní chráněny před budoucími kvantovými počítači. Nic nemusíte nastavovat: už to funguje.", demo: "post-quantum" },
          { title: "Rychlejší všude", text: "Synchronizace, váš Drive, hledání, psaní i posouvání jsou rychlejší a dlouhé chaty zůstávají plynulé." },
          { title: "Aplikace a Zobrazení v jedné liště", text: "Soubory, Zobrazení, Hledat, E-mail, Hudba a vaše aplikace jsou v jedné řadě pod polem zprávy. Když se řada zaplní, zbytek je na jedno kliknutí." },
          { title: "Jednodušší nabídka Sdílet", text: "Sdílejte Zobrazení, stránku nebo soubor z Drive jedním tlačítkem: zkopírujte odkaz, otevřete ho v prohlížeči nebo přestaňte sdílet." },
          { title: "Aplikace, Zobrazení a Soubory zvlášť", text: "V prohlížeči mají aplikace, Zobrazení a Soubory každé svůj vlastní pruh a každá dlaždice ukazuje svůj název." },
          { title: "Ostřejší vzhled", text: "Sklo ve světlém režimu je na bílé dobře vidět a Zobrazení i grafy dostaly výraznější nadpisy a vlastní barvy Stelly." },
          "Opravy chyb a vyšší spolehlivost.",
        ],
      },
      da: {
        title: "Kvantesikker kryptering, og hurtigere overalt",
        summary: "Stellas kryptering beskytter dig nu mod fremtidige kvantecomputere, synkronisering, søgning, skrivning og rulning er hurtigere, og dine apps og Visninger sidder i én ryddelig bjælke under beskedfeltet.",
        highlights: [
          { title: "Kvantesikker kryptering er slået til", text: "Din konto, dine gemte logins og forbindelserne mellem dine enheder er nu beskyttet mod fremtidige kvantecomputere. Du skal ikke indstille noget: det er allerede slået til.", demo: "post-quantum" },
          { title: "Hurtigere overalt", text: "Synkronisering, dit Drive, søgning, skrivning og rulning er hurtigere, og lange chats forbliver glidende." },
          { title: "Apps og Visninger i én bjælke", text: "Filer, Visninger, Søg, E-mail, Musik og dine apps står på én række under beskedfeltet. Når rækken er fuld, er resten ét klik væk." },
          { title: "En enklere Del-menu", text: "Del en Visning, side eller Drive-fil fra én knap: kopiér linket, åbn det i browseren, eller stop deling." },
          { title: "Apps, Visninger og Filer hver for sig", text: "I fremviseren får apps, Visninger og Filer hver deres strimmel, og hver flise viser sit navn." },
          { title: "Et skarpere udseende", text: "Glasset i lys tilstand står tydeligt frem mod hvidt, og Visninger og diagrammer får kraftigere overskrifter og Stellas egne farver." },
          "Fejlrettelser og forbedret pålidelighed.",
        ],
      },
      de: {
        title: "Post-Quanten-Sicherheit und überall schneller",
        summary: "Stellas Verschlüsselung schützt dich jetzt vor künftigen Quantencomputern, Synchronisierung, Suche, Tippen und Scrollen sind schneller, und deine Apps und Ansichten sitzen in einer aufgeräumten Leiste unter dem Nachrichtenfeld.",
        highlights: [
          { title: "Post-Quanten-Sicherheit ist aktiv", text: "Dein Konto, deine gespeicherten Anmeldedaten und die Verbindungen zwischen deinen Geräten sind jetzt vor künftigen Quantencomputern geschützt. Du musst nichts einrichten: Es ist schon an.", demo: "post-quantum" },
          { title: "Überall schneller", text: "Synchronisierung, dein Drive, Suche, Tippen und Scrollen sind schneller, und lange Chats bleiben flüssig." },
          { title: "Apps und Ansichten in einer Leiste", text: "Dateien, Ansichten, Suche, E-Mail, Musik und deine Apps sitzen in einer Reihe unter dem Nachrichtenfeld. Wird die Reihe voll, ist der Rest einen Klick entfernt." },
          { title: "Ein einfacheres Teilen-Menü", text: "Teile eine Ansicht, Seite oder Drive-Datei über einen Knopf: Link kopieren, im Browser öffnen oder Teilen beenden." },
          { title: "Apps, Ansichten und Dateien getrennt", text: "Im Viewer bekommen Apps, Ansichten und Dateien jeweils eine eigene Leiste, und jede Kachel zeigt ihren Namen." },
          { title: "Ein klareres Aussehen", text: "Das Glas im hellen Modus hebt sich deutlich vom Weiß ab, und Ansichten und Diagramme bekommen kräftigere Überschriften und Stellas eigene Farben." },
          "Fehlerbehebungen und Verbesserungen der Zuverlässigkeit.",
        ],
      },
      el: {
        title: "Μετακβαντική ασφάλεια και ταχύτητα παντού",
        summary: "Η κρυπτογράφηση της Stella σάς προστατεύει πλέον από τους μελλοντικούς κβαντικούς υπολογιστές, ο συγχρονισμός, η αναζήτηση, η πληκτρολόγηση και η κύλιση έγιναν πιο γρήγορα, και οι εφαρμογές και οι Προβολές σας βρίσκονται σε μία καθαρή γραμμή κάτω από το πλαίσιο μηνύματος.",
        highlights: [
          { title: "Η μετακβαντική ασφάλεια είναι ενεργή", text: "Ο λογαριασμός σας, οι αποθηκευμένες συνδέσεις και οι συνδέσεις μεταξύ των συσκευών σας προστατεύονται πλέον από τους μελλοντικούς κβαντικούς υπολογιστές. Δεν χρειάζεται καμία ρύθμιση: είναι ήδη ενεργή.", demo: "post-quantum" },
          { title: "Πιο γρήγορα παντού", text: "Ο συγχρονισμός, το Drive σας, η αναζήτηση, η πληκτρολόγηση και η κύλιση είναι πιο γρήγορα, και οι μεγάλες συνομιλίες παραμένουν ομαλές." },
          { title: "Εφαρμογές και Προβολές σε μία γραμμή", text: "Αρχεία, Προβολές, Αναζήτηση, Email, Μουσική και οι εφαρμογές σας βρίσκονται σε μία σειρά κάτω από το πλαίσιο μηνύματος. Όταν η σειρά γεμίσει, τα υπόλοιπα είναι ένα κλικ μακριά." },
          { title: "Ένα πιο απλό μενού Κοινοποίησης", text: "Κοινοποιήστε μια Προβολή, σελίδα ή αρχείο του Drive από ένα κουμπί: αντιγράψτε τον σύνδεσμο, ανοίξτε τον στο πρόγραμμα περιήγησης ή διακόψτε την κοινοποίηση." },
          { title: "Εφαρμογές, Προβολές και Αρχεία χωριστά", text: "Στο πρόγραμμα προβολής, οι εφαρμογές, οι Προβολές και τα Αρχεία έχουν το καθένα τη δική του λωρίδα, και κάθε πλακίδιο δείχνει το όνομά του." },
          { title: "Πιο καθαρή εμφάνιση", text: "Το γυαλί στη φωτεινή λειτουργία ξεχωρίζει καθαρά πάνω στο λευκό, και οι Προβολές και τα γραφήματα αποκτούν πιο έντονους τίτλους και τα χρώματα της Stella." },
          "Διορθώσεις σφαλμάτων και βελτιώσεις αξιοπιστίας.",
        ],
      },
      es: {
        title: "Seguridad poscuántica y más rapidez en todo",
        summary: "El cifrado de Stella ya te protege frente a los futuros ordenadores cuánticos, la sincronización, la búsqueda, la escritura y el desplazamiento son más rápidos, y tus apps y Vistas están en una barra limpia bajo el cuadro de mensaje.",
        highlights: [
          { title: "La seguridad poscuántica ya está activa", text: "Tu cuenta, tus inicios de sesión guardados y los vínculos entre tus dispositivos ya están protegidos frente a los futuros ordenadores cuánticos. No tienes que configurar nada: ya está activada.", demo: "post-quantum" },
          { title: "Más rapidez en todo", text: "La sincronización, tu Drive, la búsqueda, la escritura y el desplazamiento son más rápidos, y los chats largos siguen fluidos." },
          { title: "Apps y Vistas en una barra limpia", text: "Archivos, Vistas, Buscar, Email, Música y tus apps están en una sola fila bajo el cuadro de mensaje. Cuando la fila se llena, el resto está a un clic." },
          { title: "Un menú Compartir más sencillo", text: "Comparte una Vista, una página o un archivo del Drive desde un solo botón: copia el enlace, ábrelo en el navegador o deja de compartir." },
          { title: "Apps, Vistas y Archivos por separado", text: "En el visor, las apps, las Vistas y los Archivos tienen cada uno su propia tira, y cada miniatura muestra su nombre." },
          { title: "Un aspecto más nítido", text: "El cristal del modo claro destaca con claridad sobre el blanco, y las Vistas y los gráficos estrenan títulos más marcados y los colores propios de Stella." },
          "Corrección de errores y mejoras de fiabilidad.",
        ],
      },
      fi: {
        title: "Kvanttiturvallinen salaus ja vauhtia kaikkialle",
        summary: "Stellan salaus suojaa sinua nyt tulevilta kvanttitietokoneilta, synkronointi, haku, kirjoittaminen ja vierittäminen ovat nopeampia, ja sovelluksesi ja Näkymäsi ovat yhdessä siistissä palkissa viestikentän alla.",
        highlights: [
          { title: "Kvanttiturvallinen salaus on käytössä", text: "Tilisi, tallennetut kirjautumisesi ja laitteidesi väliset yhteydet on nyt suojattu tulevilta kvanttitietokoneilta. Mitään ei tarvitse asettaa: se on jo päällä.", demo: "post-quantum" },
          { title: "Nopeampi kaikkialla", text: "Synkronointi, Drive, haku, kirjoittaminen ja vierittäminen ovat nopeampia, ja pitkät keskustelut pysyvät sujuvina." },
          { title: "Sovellukset ja Näkymät yhdessä palkissa", text: "Tiedostot, Näkymät, Haku, Sähköposti, Musiikki ja sovelluksesi ovat yhdessä rivissä viestikentän alla. Kun rivi täyttyy, loput löytyvät yhdellä napsautuksella." },
          { title: "Yksinkertaisempi Jaa-valikko", text: "Jaa Näkymä, sivu tai Drive-tiedosto yhdestä painikkeesta: kopioi linkki, avaa se selaimessa tai lopeta jakaminen." },
          { title: "Sovellukset, Näkymät ja Tiedostot erikseen", text: "Katseluohjelmassa sovelluksilla, Näkymillä ja Tiedostoilla on kullakin oma nauhansa, ja jokainen ruutu näyttää nimensä." },
          { title: "Terävämpi ulkoasu", text: "Vaalean tilan lasi erottuu selvästi valkoista vasten, ja Näkymät ja kaaviot saavat vahvemmat otsikot ja Stellan omat värit." },
          "Virhekorjauksia ja parempaa luotettavuutta.",
        ],
      },
      fr: {
        title: "Sécurité post-quantique, et plus rapide partout",
        summary: "Le chiffrement de Stella vous protège désormais contre les futurs ordinateurs quantiques, la synchronisation, la recherche, la saisie et le défilement sont plus rapides, et vos apps et Vues tiennent dans une barre épurée sous la zone de message.",
        highlights: [
          { title: "La sécurité post-quantique est active", text: "Votre compte, vos identifiants enregistrés et les liens entre vos appareils sont désormais protégés contre les futurs ordinateurs quantiques. Rien à configurer : c'est déjà activé.", demo: "post-quantum" },
          { title: "Plus rapide partout", text: "La synchronisation, votre Drive, la recherche, la saisie et le défilement sont plus rapides, et les longues conversations restent fluides." },
          { title: "Apps et Vues dans une barre épurée", text: "Fichiers, Vues, Recherche, E-mail, Musique et vos apps tiennent sur une seule ligne sous la zone de message. Quand la ligne est pleine, le reste est à un clic." },
          { title: "Un menu Partager plus simple", text: "Partagez une Vue, une page ou un fichier du Drive depuis un seul bouton : copiez le lien, ouvrez-le dans le navigateur ou arrêtez le partage." },
          { title: "Apps, Vues et Fichiers bien séparés", text: "Dans la visionneuse, les apps, les Vues et les Fichiers ont chacun leur propre bande, et chaque vignette affiche son nom." },
          { title: "Un rendu plus net", text: "Le verre du mode clair ressort nettement sur fond blanc, et les Vues et graphiques gagnent des titres plus affirmés et les couleurs de Stella." },
          "Corrections de bugs et améliorations de la fiabilité.",
        ],
      },
      he: {
        title: "אבטחה פוסט-קוונטית, ומהירות בכל מקום",
        summary: "ההצפנה של Stella מגינה עליך עכשיו מפני מחשבים קוונטיים עתידיים, הסנכרון, החיפוש, ההקלדה והגלילה מהירים יותר, והאפליקציות והתצוגות שלך נמצאות בסרגל אחד נקי מתחת לתיבת ההודעה.",
        highlights: [
          { title: "אבטחה פוסט-קוונטית פעילה", text: "החשבון שלך, פרטי ההתחברות השמורים והקישורים בין המכשירים שלך מוגנים עכשיו מפני מחשבים קוונטיים עתידיים. אין מה להגדיר: זה כבר פועל.", demo: "post-quantum" },
          { title: "מהיר יותר בכל מקום", text: "הסנכרון, ה-Drive שלך, החיפוש, ההקלדה והגלילה מהירים יותר, וצ'אטים ארוכים נשארים חלקים." },
          { title: "אפליקציות ותצוגות בסרגל אחד", text: "קבצים, תצוגות, חיפוש, אימייל, מוזיקה והאפליקציות שלך נמצאים בשורה אחת מתחת לתיבת ההודעה. כשהשורה מתמלאת, השאר במרחק לחיצה." },
          { title: "תפריט שיתוף פשוט יותר", text: "שתף תצוגה, דף או קובץ מה-Drive מכפתור אחד: העתק את הקישור, פתח אותו בדפדפן או הפסק לשתף." },
          { title: "אפליקציות, תצוגות וקבצים בנפרד", text: "במציג, לאפליקציות, לתצוגות ולקבצים יש פס משלהם, וכל אריח מציג את שמו." },
          { title: "מראה חד יותר", text: "הזכוכית במצב בהיר בולטת בבירור על רקע לבן, ותצוגות ותרשימים מקבלים כותרות בולטות יותר ואת הצבעים של Stella." },
          "תיקוני באגים ושיפורי אמינות.",
        ],
      },
      hi: {
        title: "क्वांटम-सुरक्षित एन्क्रिप्शन, और हर जगह ज़्यादा तेज़",
        summary: "Stella का एन्क्रिप्शन अब आपको भविष्य के क्वांटम कंप्यूटरों से बचाता है, सिंक, खोज, टाइपिंग और स्क्रॉलिंग तेज़ हो गए हैं, और आपके ऐप्स और व्यू मैसेज बॉक्स के नीचे एक साफ़ बार में रहते हैं।",
        highlights: [
          { title: "क्वांटम-सुरक्षित एन्क्रिप्शन चालू है", text: "आपका खाता, सहेजे गए लॉगिन और आपके डिवाइसों के बीच के कनेक्शन अब भविष्य के क्वांटम कंप्यूटरों से सुरक्षित हैं। कुछ भी सेट करने की ज़रूरत नहीं: यह पहले से चालू है।", demo: "post-quantum" },
          { title: "हर जगह ज़्यादा तेज़", text: "सिंक, आपका Drive, खोज, टाइपिंग और स्क्रॉलिंग सब तेज़ हैं, और लंबी चैट भी सहज रहती हैं।" },
          { title: "ऐप्स और व्यू एक साफ़ बार में", text: "फ़ाइलें, व्यू, खोज, ईमेल, म्यूज़िक और आपके ऐप्स मैसेज बॉक्स के नीचे एक ही पंक्ति में हैं। पंक्ति भर जाने पर बाकी बस एक क्लिक दूर हैं।" },
          { title: "आसान शेयर मेन्यू", text: "किसी व्यू, पेज या Drive फ़ाइल को एक बटन से शेयर करें: लिंक कॉपी करें, ब्राउज़र में खोलें, या शेयर करना बंद करें।" },
          { title: "ऐप्स, व्यू और फ़ाइलें अलग-अलग", text: "व्यूअर में ऐप्स, व्यू और फ़ाइलों की अपनी-अपनी पट्टी है, और हर टाइल पर उसका नाम दिखता है।" },
          { title: "और साफ़ रूप", text: "लाइट मोड का ग्लास सफ़ेद पर साफ़ दिखता है, और व्यू व चार्ट को ज़्यादा उभरे हुए शीर्षक और Stella के अपने रंग मिले हैं।" },
          "बग सुधार और विश्वसनीयता में सुधार।",
        ],
      },
      hu: {
        title: "Kvantumbiztos titkosítás, és minden gyorsabb",
        summary: "A Stella titkosítása mostantól a jövő kvantumszámítógépeitől is véd, a szinkronizálás, a keresés, a gépelés és a görgetés gyorsabb, az appjaid és Nézeteid pedig egyetlen letisztult sávban vannak az üzenetmező alatt.",
        highlights: [
          { title: "A kvantumbiztos titkosítás bekapcsolva", text: "A fiókod, a mentett bejelentkezéseid és az eszközeid közötti kapcsolatok mostantól a jövő kvantumszámítógépeitől is védve vannak. Semmit nem kell beállítanod: már be van kapcsolva.", demo: "post-quantum" },
          { title: "Minden gyorsabb", text: "A szinkronizálás, a Drive, a keresés, a gépelés és a görgetés gyorsabb, a hosszú csevegések pedig gördülékenyek maradnak." },
          { title: "Appok és Nézetek egy sávban", text: "A Fájlok, Nézetek, Keresés, E-mail, Zene és az appjaid egy sorban vannak az üzenetmező alatt. Ha a sor megtelik, a többi egy kattintásra van." },
          { title: "Egyszerűbb Megosztás menü", text: "Ossz meg egy Nézetet, oldalt vagy Drive-fájlt egyetlen gombbal: másold a hivatkozást, nyisd meg a böngészőben, vagy állítsd le a megosztást." },
          { title: "Appok, Nézetek és Fájlok külön", text: "A megjelenítőben az appok, a Nézetek és a Fájlok külön sávot kapnak, és minden csempén látszik a neve." },
          { title: "Élesebb megjelenés", text: "A világos mód üvegeffektje jól látszik a fehéren, a Nézetek és diagramok pedig hangsúlyosabb címsorokat és a Stella saját színeit kapják." },
          "Hibajavítások és megbízhatósági fejlesztések.",
        ],
      },
      id: {
        title: "Keamanan pascakuantum, dan lebih cepat di mana-mana",
        summary: "Enkripsi Stella kini melindungimu dari komputer kuantum masa depan, sinkronisasi, pencarian, mengetik, dan menggulir jadi lebih cepat, dan aplikasi serta Tampilanmu ada di satu bilah rapi di bawah kotak pesan.",
        highlights: [
          { title: "Keamanan pascakuantum sudah aktif", text: "Akunmu, login yang tersimpan, dan tautan antarperangkatmu kini terlindungi dari komputer kuantum masa depan. Tidak ada yang perlu diatur: sudah aktif.", demo: "post-quantum" },
          { title: "Lebih cepat di mana-mana", text: "Sinkronisasi, Drive-mu, pencarian, mengetik, dan menggulir semuanya lebih cepat, dan obrolan panjang tetap lancar." },
          { title: "Aplikasi dan Tampilan dalam satu bilah", text: "Berkas, Tampilan, Cari, Email, Musik, dan aplikasimu ada dalam satu baris di bawah kotak pesan. Saat baris penuh, sisanya cukup satu klik." },
          { title: "Menu Bagikan yang lebih sederhana", text: "Bagikan Tampilan, halaman, atau berkas Drive dari satu tombol: salin tautan, buka di browser, atau berhenti berbagi." },
          { title: "Aplikasi, Tampilan, dan Berkas terpisah", text: "Di penampil, aplikasi, Tampilan, dan Berkas masing-masing punya jalurnya sendiri, dan setiap ubin menampilkan namanya." },
          { title: "Tampilan yang lebih tajam", text: "Kaca di mode terang terlihat jelas di atas putih, dan Tampilan serta grafik mendapat judul yang lebih tegas dan warna khas Stella." },
          "Perbaikan bug dan peningkatan keandalan.",
        ],
      },
      it: {
        title: "Sicurezza post-quantistica e più velocità ovunque",
        summary: "La crittografia di Stella ora ti protegge dai futuri computer quantistici, sincronizzazione, ricerca, digitazione e scorrimento sono più veloci, e le tue app e Viste stanno in una barra pulita sotto il campo del messaggio.",
        highlights: [
          { title: "La sicurezza post-quantistica è attiva", text: "Il tuo account, gli accessi salvati e i collegamenti tra i tuoi dispositivi sono ora protetti dai futuri computer quantistici. Non devi configurare nulla: è già attiva.", demo: "post-quantum" },
          { title: "Più veloce ovunque", text: "Sincronizzazione, il tuo Drive, ricerca, digitazione e scorrimento sono più rapidi, e le chat lunghe restano fluide." },
          { title: "App e Viste in una barra pulita", text: "File, Viste, Cerca, Email, Musica e le tue app stanno in un'unica fila sotto il campo del messaggio. Quando la fila è piena, il resto è a un clic." },
          { title: "Un menu Condividi più semplice", text: "Condividi una Vista, una pagina o un file del Drive da un solo pulsante: copia il link, aprilo nel browser o interrompi la condivisione." },
          { title: "App, Viste e File separati", text: "Nel visualizzatore, app, Viste e File hanno ciascuno la propria striscia, e ogni riquadro mostra il suo nome." },
          { title: "Un aspetto più nitido", text: "Il vetro della modalità chiara risalta bene sul bianco, e Viste e grafici hanno titoli più decisi e i colori di Stella." },
          "Correzioni di bug e miglioramenti dell'affidabilità.",
        ],
      },
      ja: {
        title: "耐量子セキュリティと、あらゆる場面での高速化",
        summary: "Stella の暗号化が将来の量子コンピューターからもあなたを守るようになり、同期・検索・入力・スクロールが速くなりました。アプリとビューはメッセージ欄の下のすっきりした1本のバーにまとまります。",
        highlights: [
          { title: "耐量子セキュリティが有効に", text: "アカウント、保存したログイン情報、デバイス間の接続が、将来の量子コンピューターからも守られるようになりました。設定は不要で、すでに有効です。", demo: "post-quantum" },
          { title: "あらゆる場面で高速に", text: "同期、Drive、検索、入力、スクロールがすべて速くなり、長いチャットもなめらかなままです。" },
          { title: "アプリとビューを1本のバーに", text: "ファイル、ビュー、検索、メール、ミュージック、そしてあなたのアプリが、メッセージ欄の下の1列に並びます。並びきらない分もワンクリックで開けます。" },
          { title: "シンプルになった共有メニュー", text: "ビュー、ページ、Drive のファイルを1つのボタンから共有できます。リンクをコピー、ブラウザで開く、共有を停止から選べます。" },
          { title: "アプリ・ビュー・ファイルを分けて表示", text: "ビューアーではアプリ、ビュー、ファイルがそれぞれ専用の列に並び、各タイルに名前が表示されます。" },
          { title: "よりくっきりした見た目", text: "ライトモードのガラスが白い背景でもはっきり見えるようになり、ビューとグラフの見出しはより力強く、Stella 独自の色になりました。" },
          "バグの修正と信頼性の向上。",
        ],
      },
      ko: {
        title: "양자 내성 보안, 그리고 모든 곳에서 더 빠르게",
        summary: "이제 Stella의 암호화가 미래의 양자 컴퓨터로부터 사용자를 보호하고, 동기화·검색·입력·스크롤이 더 빨라졌으며, 앱과 뷰가 메시지 입력란 아래의 깔끔한 바 하나에 모였습니다.",
        highlights: [
          { title: "양자 내성 보안이 적용되었습니다", text: "계정, 저장된 로그인 정보, 기기 간 연결이 이제 미래의 양자 컴퓨터로부터 보호됩니다. 따로 설정할 것은 없습니다. 이미 켜져 있습니다.", demo: "post-quantum" },
          { title: "모든 곳에서 더 빠르게", text: "동기화, Drive, 검색, 입력, 스크롤이 모두 빨라졌고, 긴 채팅도 부드럽게 유지됩니다." },
          { title: "앱과 뷰를 깔끔한 바 하나에", text: "파일, 뷰, 검색, 이메일, 음악, 그리고 내 앱이 메시지 입력란 아래 한 줄에 놓입니다. 줄이 가득 차면 나머지는 클릭 한 번이면 열 수 있습니다." },
          { title: "더 간단해진 공유 메뉴", text: "뷰, 페이지, Drive 파일을 버튼 하나로 공유하세요. 링크 복사, 브라우저에서 열기, 공유 중지를 고를 수 있습니다." },
          { title: "앱, 뷰, 파일을 따로따로", text: "뷰어에서 앱, 뷰, 파일이 각자 자기 줄을 갖고, 모든 타일에 이름이 표시됩니다." },
          { title: "더 선명한 모습", text: "라이트 모드의 유리 효과가 흰 배경에서도 또렷하게 보이고, 뷰와 차트는 더 굵은 제목과 Stella 고유의 색을 갖추었습니다." },
          "버그 수정 및 안정성 개선.",
        ],
      },
      nb: {
        title: "Kvantesikker kryptering, og raskere overalt",
        summary: "Stellas kryptering beskytter deg nå mot fremtidige kvantedatamaskiner, synkronisering, søk, skriving og rulling går raskere, og appene og Visningene dine ligger i én ryddig linje under meldingsfeltet.",
        highlights: [
          { title: "Kvantesikker kryptering er på", text: "Kontoen din, lagrede pålogginger og koblingene mellom enhetene dine er nå beskyttet mot fremtidige kvantedatamaskiner. Du trenger ikke stille inn noe: det er allerede på.", demo: "post-quantum" },
          { title: "Raskere overalt", text: "Synkronisering, Drive, søk, skriving og rulling går raskere, og lange samtaler holder seg jevne." },
          { title: "Apper og Visninger i én ryddig linje", text: "Filer, Visninger, Søk, E-post, Musikk og appene dine står på én rad under meldingsfeltet. Når raden er full, er resten ett klikk unna." },
          { title: "En enklere Del-meny", text: "Del en Visning, side eller Drive-fil fra én knapp: kopier lenken, åpne den i nettleseren eller slutt å dele." },
          { title: "Apper, Visninger og Filer hver for seg", text: "I visningsprogrammet får apper, Visninger og Filer hver sin stripe, og hver flis viser navnet sitt." },
          { title: "Et skarpere utseende", text: "Glasset i lys modus skiller seg tydelig ut mot hvitt, og Visninger og diagrammer får kraftigere overskrifter og Stellas egne farger." },
          "Feilrettinger og bedre pålitelighet.",
        ],
      },
      nl: {
        title: "Post-kwantumbeveiliging, en overal sneller",
        summary: "Stella's versleuteling beschermt je nu tegen toekomstige kwantumcomputers, synchroniseren, zoeken, typen en scrollen gaan sneller, en je apps en Weergaven staan in één overzichtelijke balk onder het berichtvak.",
        highlights: [
          { title: "Post-kwantumbeveiliging is actief", text: "Je account, opgeslagen inloggegevens en de verbindingen tussen je apparaten zijn nu beschermd tegen toekomstige kwantumcomputers. Je hoeft niets in te stellen: het staat al aan.", demo: "post-quantum" },
          { title: "Overal sneller", text: "Synchroniseren, je Drive, zoeken, typen en scrollen gaan allemaal sneller, en lange chats blijven soepel." },
          { title: "Apps en Weergaven in één balk", text: "Bestanden, Weergaven, Zoeken, E-mail, Muziek en je apps staan in één rij onder het berichtvak. Is de rij vol, dan is de rest één klik verwijderd." },
          { title: "Een eenvoudiger Delen-menu", text: "Deel een Weergave, pagina of Drive-bestand met één knop: kopieer de link, open hem in je browser of stop met delen." },
          { title: "Apps, Weergaven en Bestanden apart", text: "In de viewer krijgen apps, Weergaven en Bestanden elk hun eigen strook, en elke tegel toont zijn naam." },
          { title: "Een scherpere look", text: "Het glas in de lichte modus valt duidelijk op tegen wit, en Weergaven en grafieken krijgen krachtigere koppen en Stella's eigen kleuren." },
          "Bugfixes en verbeteringen in betrouwbaarheid.",
        ],
      },
      pl: {
        title: "Bezpieczeństwo postkwantowe i szybciej wszędzie",
        summary: "Szyfrowanie Stelli chroni Cię teraz przed przyszłymi komputerami kwantowymi, synchronizacja, wyszukiwanie, pisanie i przewijanie działają szybciej, a Twoje aplikacje i Widoki mieszczą się w jednym czystym pasku pod polem wiadomości.",
        highlights: [
          { title: "Bezpieczeństwo postkwantowe jest włączone", text: "Twoje konto, zapisane dane logowania i połączenia między Twoimi urządzeniami są teraz chronione przed przyszłymi komputerami kwantowymi. Nie musisz niczego ustawiać: to już działa.", demo: "post-quantum" },
          { title: "Szybciej wszędzie", text: "Synchronizacja, Twój Drive, wyszukiwanie, pisanie i przewijanie działają szybciej, a długie czaty pozostają płynne." },
          { title: "Aplikacje i Widoki w jednym pasku", text: "Pliki, Widoki, Szukaj, E-mail, Muzyka i Twoje aplikacje stoją w jednym rzędzie pod polem wiadomości. Gdy rząd się zapełni, reszta jest o jedno kliknięcie." },
          { title: "Prostsze menu Udostępnij", text: "Udostępnij Widok, stronę lub plik z Drive jednym przyciskiem: skopiuj link, otwórz go w przeglądarce albo przestań udostępniać." },
          { title: "Aplikacje, Widoki i Pliki osobno", text: "W przeglądarce plików aplikacje, Widoki i Pliki mają osobne paski, a każdy kafelek pokazuje swoją nazwę." },
          { title: "Wyraźniejszy wygląd", text: "Szkło w trybie jasnym wyraźnie odcina się od bieli, a Widoki i wykresy dostały mocniejsze nagłówki i kolory Stelli." },
          "Poprawki błędów i większa niezawodność.",
        ],
      },
      pt: {
        title: "Segurança pós-quântica e mais rapidez em tudo",
        summary: "A criptografia da Stella agora protege você contra os futuros computadores quânticos, a sincronização, a pesquisa, a digitação e a rolagem estão mais rápidas, e seus apps e Visualizações ficam numa barra limpa abaixo da caixa de mensagem.",
        highlights: [
          { title: "A segurança pós-quântica está ativa", text: "Sua conta, seus logins salvos e as conexões entre seus dispositivos agora estão protegidos contra os futuros computadores quânticos. Não há nada para configurar: já está ativada.", demo: "post-quantum" },
          { title: "Mais rapidez em tudo", text: "A sincronização, seu Drive, a pesquisa, a digitação e a rolagem estão mais rápidas, e conversas longas continuam fluidas." },
          { title: "Apps e Visualizações numa barra limpa", text: "Arquivos, Visualizações, Pesquisar, E-mail, Música e seus apps ficam numa só fileira abaixo da caixa de mensagem. Quando a fileira enche, o resto está a um clique." },
          { title: "Um menu Compartilhar mais simples", text: "Compartilhe uma Visualização, página ou arquivo do Drive com um só botão: copie o link, abra no navegador ou pare de compartilhar." },
          { title: "Apps, Visualizações e Arquivos separados", text: "No visualizador, apps, Visualizações e Arquivos ganham cada um sua própria faixa, e cada miniatura mostra seu nome." },
          { title: "Um visual mais nítido", text: "O vidro do modo claro se destaca bem sobre o branco, e as Visualizações e os gráficos ganham títulos mais marcantes e as cores da Stella." },
          "Correções de bugs e melhorias de confiabilidade.",
        ],
      },
      ro: {
        title: "Securitate post-cuantică și mai rapid peste tot",
        summary: "Criptarea Stella te protejează acum de viitoarele computere cuantice, sincronizarea, căutarea, tastarea și derularea sunt mai rapide, iar aplicațiile și Vizualizările tale stau într-o singură bară curată sub caseta de mesaj.",
        highlights: [
          { title: "Securitatea post-cuantică este activă", text: "Contul tău, autentificările salvate și legăturile dintre dispozitivele tale sunt acum protejate de viitoarele computere cuantice. Nu trebuie să configurezi nimic: este deja activă.", demo: "post-quantum" },
          { title: "Mai rapid peste tot", text: "Sincronizarea, Drive-ul tău, căutarea, tastarea și derularea sunt mai rapide, iar conversațiile lungi rămân fluide." },
          { title: "Aplicații și Vizualizări într-o singură bară", text: "Fișiere, Vizualizări, Căutare, E-mail, Muzică și aplicațiile tale stau pe un singur rând sub caseta de mesaj. Când rândul se umple, restul sunt la un clic distanță." },
          { title: "Un meniu Partajează mai simplu", text: "Partajează o Vizualizare, o pagină sau un fișier din Drive dintr-un singur buton: copiază linkul, deschide-l în browser sau oprește partajarea." },
          { title: "Aplicații, Vizualizări și Fișiere separat", text: "În vizualizator, aplicațiile, Vizualizările și Fișierele au fiecare propria bandă, iar fiecare miniatură își arată numele." },
          { title: "Un aspect mai clar", text: "Sticla din modul luminos se vede clar pe alb, iar Vizualizările și graficele primesc titluri mai pronunțate și culorile Stella." },
          "Remedieri de erori și îmbunătățiri ale fiabilității.",
        ],
      },
      ru: {
        title: "Постквантовая защита и скорость во всём",
        summary: "Шифрование Stella теперь защищает вас от будущих квантовых компьютеров, синхронизация, поиск, набор текста и прокрутка стали быстрее, а ваши приложения и представления собраны в одной аккуратной панели под полем сообщения.",
        highlights: [
          { title: "Постквантовая защита включена", text: "Ваш аккаунт, сохранённые данные для входа и связи между вашими устройствами теперь защищены от будущих квантовых компьютеров. Ничего настраивать не нужно: всё уже работает.", demo: "post-quantum" },
          { title: "Быстрее во всём", text: "Синхронизация, ваш Drive, поиск, набор текста и прокрутка стали быстрее, а длинные чаты остаются плавными." },
          { title: "Приложения и представления в одной панели", text: "Файлы, представления, поиск, почта, музыка и ваши приложения стоят в одном ряду под полем сообщения. Когда ряд заполнен, остальное — в одном клике." },
          { title: "Простое меню «Поделиться»", text: "Делитесь представлением, страницей или файлом из Drive одной кнопкой: скопируйте ссылку, откройте её в браузере или закройте доступ." },
          { title: "Приложения, представления и файлы — отдельно", text: "В окне просмотра у приложений, представлений и файлов своя полоса, и на каждой плитке видно её название." },
          { title: "Более чёткий вид", text: "Стекло в светлой теме хорошо видно на белом, а представления и графики получили более выразительные заголовки и фирменные цвета Stella." },
          "Исправления ошибок и повышение надёжности.",
        ],
      },
      sv: {
        title: "Kvantsäker kryptering, och snabbare överallt",
        summary: "Stellas kryptering skyddar dig nu mot framtida kvantdatorer, synkning, sökning, skrivande och scrollning går snabbare, och dina appar och Vyer finns i ett rent fält under meddelanderutan.",
        highlights: [
          { title: "Kvantsäker kryptering är på", text: "Ditt konto, dina sparade inloggningar och kopplingarna mellan dina enheter skyddas nu mot framtida kvantdatorer. Du behöver inte ställa in något: det är redan på.", demo: "post-quantum" },
          { title: "Snabbare överallt", text: "Synkning, din Drive, sökning, skrivande och scrollning går snabbare, och långa chattar flyter på." },
          { title: "Appar och Vyer i ett rent fält", text: "Filer, Vyer, Sök, E-post, Musik och dina appar ligger i en rad under meddelanderutan. När raden är full finns resten ett klick bort." },
          { title: "En enklare Dela-meny", text: "Dela en Vy, sida eller Drive-fil från en knapp: kopiera länken, öppna den i webbläsaren eller sluta dela." },
          { title: "Appar, Vyer och Filer för sig", text: "I visaren får appar, Vyer och Filer var sin remsa, och varje ruta visar sitt namn." },
          { title: "Ett skarpare utseende", text: "Glaset i ljust läge syns tydligt mot vitt, och Vyer och diagram får tydligare rubriker och Stellas egna färger." },
          "Buggfixar och förbättrad tillförlitlighet.",
        ],
      },
      th: {
        title: "ความปลอดภัยหลังควอนตัม และเร็วขึ้นทุกที่",
        summary: "การเข้ารหัสของ Stella ปกป้องคุณจากคอมพิวเตอร์ควอนตัมในอนาคตแล้ว การซิงค์ การค้นหา การพิมพ์ และการเลื่อนเร็วขึ้น และแอปกับมุมมองของคุณอยู่รวมในแถบเดียวที่เรียบร้อยใต้ช่องข้อความ",
        highlights: [
          { title: "ความปลอดภัยหลังควอนตัมเปิดใช้แล้ว", text: "บัญชี ข้อมูลเข้าสู่ระบบที่บันทึกไว้ และการเชื่อมต่อระหว่างอุปกรณ์ของคุณได้รับการปกป้องจากคอมพิวเตอร์ควอนตัมในอนาคตแล้ว ไม่ต้องตั้งค่าอะไร: เปิดใช้อยู่แล้ว", demo: "post-quantum" },
          { title: "เร็วขึ้นทุกที่", text: "การซิงค์ Drive การค้นหา การพิมพ์ และการเลื่อนเร็วขึ้นทั้งหมด และแชทยาวๆ ก็ยังลื่นไหล" },
          { title: "แอปและมุมมองในแถบเดียว", text: "ไฟล์ มุมมอง ค้นหา อีเมล เพลง และแอปของคุณอยู่ในแถวเดียวใต้ช่องข้อความ เมื่อแถวเต็ม ที่เหลือก็อยู่ห่างแค่คลิกเดียว" },
          { title: "เมนูแชร์ที่ง่ายขึ้น", text: "แชร์มุมมอง หน้า หรือไฟล์ใน Drive ได้จากปุ่มเดียว: คัดลอกลิงก์ เปิดในเบราว์เซอร์ หรือหยุดแชร์" },
          { title: "แยกแอป มุมมอง และไฟล์ออกจากกัน", text: "ในตัวแสดงผล แอป มุมมอง และไฟล์ต่างมีแถบของตัวเอง และทุกไทล์แสดงชื่อของมัน" },
          { title: "หน้าตาคมชัดขึ้น", text: "กระจกในโหมดสว่างโดดเด่นชัดเจนบนพื้นขาว และมุมมองกับกราฟได้หัวข้อที่เด่นขึ้นพร้อมสีประจำของ Stella" },
          "แก้ไขข้อบกพร่องและปรับปรุงความเสถียร",
        ],
      },
      tr: {
        title: "Kuantum sonrası güvenlik ve her yerde daha hız",
        summary: "Stella'nın şifrelemesi artık seni gelecekteki kuantum bilgisayarlarına karşı koruyor; eşitleme, arama, yazma ve kaydırma daha hızlı, uygulamaların ve Görünümlerin de mesaj kutusunun altındaki tek ve sade bir çubukta.",
        highlights: [
          { title: "Kuantum sonrası güvenlik etkin", text: "Hesabın, kayıtlı girişlerin ve cihazların arasındaki bağlantılar artık gelecekteki kuantum bilgisayarlarına karşı korunuyor. Ayarlaman gereken bir şey yok: zaten açık.", demo: "post-quantum" },
          { title: "Her yerde daha hızlı", text: "Eşitleme, Drive'ın, arama, yazma ve kaydırma daha hızlı; uzun sohbetler de akıcı kalıyor." },
          { title: "Uygulamalar ve Görünümler tek çubukta", text: "Dosyalar, Görünümler, Ara, E-posta, Müzik ve uygulamaların mesaj kutusunun altında tek sırada. Sıra dolduğunda geri kalanı bir tık uzağında." },
          { title: "Daha basit bir Paylaş menüsü", text: "Bir Görünümü, sayfayı ya da Drive dosyasını tek düğmeyle paylaş: bağlantıyı kopyala, tarayıcıda aç ya da paylaşımı durdur." },
          { title: "Uygulamalar, Görünümler ve Dosyalar ayrı ayrı", text: "Görüntüleyicide uygulamalar, Görünümler ve Dosyalar kendi şeritlerinde duruyor ve her kutucuk adını gösteriyor." },
          { title: "Daha net bir görünüm", text: "Açık moddaki cam efekti beyaz üzerinde net seçiliyor; Görünümler ve grafikler daha belirgin başlıklar ve Stella'nın kendi renklerini alıyor." },
          "Hata düzeltmeleri ve güvenilirlik iyileştirmeleri.",
        ],
      },
      vi: {
        title: "Bảo mật hậu lượng tử, và nhanh hơn ở mọi nơi",
        summary: "Mã hóa của Stella giờ bảo vệ bạn trước máy tính lượng tử trong tương lai, đồng bộ, tìm kiếm, gõ phím và cuộn đều nhanh hơn, còn ứng dụng và Chế độ xem của bạn nằm gọn trong một thanh dưới ô tin nhắn.",
        highlights: [
          { title: "Bảo mật hậu lượng tử đã bật", text: "Tài khoản, thông tin đăng nhập đã lưu và kết nối giữa các thiết bị của bạn giờ được bảo vệ trước máy tính lượng tử trong tương lai. Không cần thiết lập gì: tính năng đã bật sẵn.", demo: "post-quantum" },
          { title: "Nhanh hơn ở mọi nơi", text: "Đồng bộ, Drive, tìm kiếm, gõ phím và cuộn đều nhanh hơn, và các cuộc trò chuyện dài vẫn mượt mà." },
          { title: "Ứng dụng và Chế độ xem trong một thanh", text: "Tệp, Chế độ xem, Tìm kiếm, Email, Nhạc và ứng dụng của bạn nằm trên một hàng dưới ô tin nhắn. Khi hàng đầy, phần còn lại chỉ cách một cú nhấp." },
          { title: "Menu Chia sẻ đơn giản hơn", text: "Chia sẻ một Chế độ xem, trang hoặc tệp Drive từ một nút: sao chép liên kết, mở trong trình duyệt hoặc dừng chia sẻ." },
          { title: "Ứng dụng, Chế độ xem và Tệp tách riêng", text: "Trong trình xem, ứng dụng, Chế độ xem và Tệp mỗi loại có dải riêng, và mỗi ô đều hiện tên." },
          { title: "Giao diện sắc nét hơn", text: "Hiệu ứng kính ở chế độ sáng nổi rõ trên nền trắng, còn Chế độ xem và biểu đồ có tiêu đề đậm hơn và màu riêng của Stella." },
          "Sửa lỗi và cải thiện độ tin cậy.",
        ],
      },
      "zh-Hans": {
        title: "抗量子安全，全面提速",
        summary: "Stella 的加密现在能抵御未来的量子计算机，同步、搜索、输入和滚动都更快了，你的应用和视图都放在消息框下方一条简洁的栏里。",
        highlights: [
          { title: "抗量子安全已启用", text: "你的账户、已保存的登录信息以及设备之间的连接，现在都能抵御未来的量子计算机。无需任何设置：已经默认开启。", demo: "post-quantum" },
          { title: "全面提速", text: "同步、你的 Drive、搜索、输入和滚动都更快了，长对话也依然流畅。" },
          { title: "应用和视图集中在一条栏里", text: "文件、视图、搜索、邮件、音乐和你的应用排成一行，位于消息框下方。一行放不下时，其余的点一下就能找到。" },
          { title: "更简单的分享菜单", text: "通过一个按钮分享视图、页面或 Drive 文件：复制链接、在浏览器中打开，或停止共享。" },
          { title: "应用、视图和文件分开显示", text: "在查看器中，应用、视图和文件各有自己的一栏，每个缩略图都会显示名称。" },
          { title: "更清晰的外观", text: "浅色模式下的玻璃效果在白色背景上清晰可见，视图和图表也有了更醒目的标题和 Stella 自己的配色。" },
          "错误修复和可靠性改进。",
        ],
      },
      "zh-Hant": {
        title: "抗量子安全，全面加速",
        summary: "Stella 的加密現在能抵禦未來的量子電腦，同步、搜尋、輸入和捲動都更快了，你的應用程式和檢視都放在訊息框下方一條簡潔的列中。",
        highlights: [
          { title: "抗量子安全已啟用", text: "你的帳號、已儲存的登入資訊以及裝置之間的連線，現在都能抵禦未來的量子電腦。無需任何設定：已經預設開啟。", demo: "post-quantum" },
          { title: "全面加速", text: "同步、你的 Drive、搜尋、輸入和捲動都更快了，長對話也依然流暢。" },
          { title: "應用程式和檢視集中在一條列中", text: "檔案、檢視、搜尋、郵件、音樂和你的應用程式排成一列，位於訊息框下方。一列放不下時，其餘的點一下就能找到。" },
          { title: "更簡單的分享選單", text: "透過一個按鈕分享檢視、頁面或 Drive 檔案：複製連結、在瀏覽器中開啟，或停止共享。" },
          { title: "應用程式、檢視和檔案分開顯示", text: "在檢視器中，應用程式、檢視和檔案各有自己的一列，每個縮圖都會顯示名稱。" },
          { title: "更清晰的外觀", text: "淺色模式下的玻璃效果在白色背景上清楚可見，檢視和圖表也有了更醒目的標題和 Stella 自己的配色。" },
          "錯誤修正和可靠性改進。",
        ],
      },
    },
  },
  {
    date: "2026-12-06",
    release: 91,
    at: "2026-12-07T05:09:46.034Z",
    title: "Faster, lighter, and Apps that open instantly",
    summary: "Stella uses far less memory and responds faster, Apps open instantly over your chat, folders show previews, and search finds what you describe.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      { title: "Faster and lighter", text: "Stella uses far less memory when it's sitting idle, and responds faster." },
      { title: "Apps open instantly", text: "Open an App and it's right there over your chat, ready to use. Send Stella a message and it steps aside so you can see the answer." },
      { title: "See your folders", text: "Folders open as a grid of previews: photos, the first page of each PDF, and videos marked with a play badge. Open any file without leaving Stella." },
      { title: "Search that understands you", text: "Find past conversations and files by describing them, not just by the exact words." },
      { title: "Send feedback anonymously", text: "A new option in Send feedback leaves your name and email off." },
      "Bug fixes and reliability improvements.",
    ],
    translations: {
      ar: {
        title: "أسرع وأخف، وتطبيقات تفتح فورًا",
        summary: "تستخدم Stella ذاكرة أقل بكثير وتستجيب أسرع، وتفتح التطبيقات فورًا فوق محادثتك، وتعرض المجلدات معاينات، ويجد البحث ما تصفه.",
        highlights: [
          { title: "أسرع وأخف", text: "تستخدم Stella ذاكرة أقل بكثير وهي في وضع الخمول، وتستجيب أسرع." },
          { title: "تطبيقات تفتح فورًا", text: "افتح تطبيقًا وستجده فوق محادثتك مباشرةً، جاهزًا للاستخدام. أرسل رسالة إلى Stella وسيتنحى التطبيق جانبًا لترى الإجابة." },
          { title: "شاهد مجلداتك", text: "تُفتح المجلدات كشبكة من المعاينات: الصور، والصفحة الأولى من كل ملف PDF، ومقاطع الفيديو مع شارة تشغيل. افتح أي ملف دون مغادرة Stella." },
          { title: "بحث يفهمك", text: "اعثر على المحادثات والملفات السابقة بوصفها، لا بالكلمات المطابقة فقط." },
          { title: "ملاحظات دون الكشف عن الهوية", text: "خيار جديد في «أرسل ملاحظات» يرسلها دون اسمك وبريدك الإلكتروني." },
          "إصلاحات للأخطاء وتحسينات في الموثوقية.",
        ],
      },
      cs: {
        title: "Rychlejší, lehčí a aplikace, které se otevřou hned",
        summary: "Stella využívá mnohem méně paměti a odpovídá rychleji, aplikace se otevírají hned nad chatem, složky ukazují náhledy a vyhledávání najde, co popíšeš.",
        highlights: [
          { title: "Rychlejší a lehčí", text: "Stella v nečinnosti využívá mnohem méně paměti a odpovídá rychleji." },
          { title: "Aplikace hned", text: "Otevři aplikaci a je hned nad tvým chatem, připravená k použití. Pošli Stelle zprávu a aplikace ustoupí stranou, aby byla vidět odpověď." },
          { title: "Náhledy složek", text: "Složky se otevírají jako mřížka náhledů: fotky, první stránka každého PDF a videa označená ikonou přehrávání. Jakýkoli soubor otevřeš přímo ve Stelle." },
          { title: "Vyhledávání, které ti rozumí", text: "Najdi dřívější konverzace a soubory tím, že je popíšeš, ne jen podle přesných slov." },
          { title: "Anonymní zpětná vazba", text: "Nová možnost v „Odeslat zpětnou vazbu“ vynechá tvé jméno a e-mail." },
          "Opravy chyb a vyšší spolehlivost.",
        ],
      },
      da: {
        title: "Hurtigere, lettere og apps, der åbner med det samme",
        summary: "Stella bruger langt mindre hukommelse og svarer hurtigere, apps åbner med det samme oven på din chat, mapper viser forhåndsvisninger, og søgningen finder det, du beskriver.",
        highlights: [
          { title: "Hurtigere og lettere", text: "Stella bruger langt mindre hukommelse i tomgang og svarer hurtigere." },
          { title: "Apps åbner med det samme", text: "Åbn en app, og den ligger lige oven på din chat, klar til brug. Send Stella en besked, og appen træder til side, så du kan se svaret." },
          { title: "Se dine mapper", text: "Mapper åbner som et gitter af forhåndsvisninger: fotos, første side af hver PDF og videoer markeret med et afspilningsmærke. Åbn enhver fil uden at forlade Stella." },
          { title: "Søgning, der forstår dig", text: "Find tidligere samtaler og filer ved at beskrive dem, ikke kun med de præcise ord." },
          { title: "Send feedback anonymt", text: "En ny mulighed i \"Send feedback\" udelader dit navn og din e-mail." },
          "Fejlrettelser og forbedret pålidelighed.",
        ],
      },
      de: {
        title: "Schneller, leichter und Apps, die sofort öffnen",
        summary: "Stella braucht viel weniger Speicher und antwortet schneller, Apps öffnen sich sofort über deinem Chat, Ordner zeigen Vorschauen, und die Suche findet, was du beschreibst.",
        highlights: [
          { title: "Schneller und leichter", text: "Stella braucht im Leerlauf viel weniger Arbeitsspeicher und antwortet schneller." },
          { title: "Apps öffnen sofort", text: "Öffne eine App, und sie ist sofort über deinem Chat da, bereit zur Nutzung. Schreib Stella eine Nachricht, und die App tritt beiseite, damit du die Antwort siehst." },
          { title: "Deine Ordner im Blick", text: "Ordner öffnen sich als Raster mit Vorschauen: Fotos, die erste Seite jeder PDF und Videos mit einem Play-Symbol. Öffne jede Datei, ohne Stella zu verlassen." },
          { title: "Eine Suche, die dich versteht", text: "Finde frühere Unterhaltungen und Dateien, indem du sie beschreibst, nicht nur über die genauen Wörter." },
          { title: "Anonymes Feedback", text: "Eine neue Option unter „Feedback senden“ lässt deinen Namen und deine E-Mail-Adresse weg." },
          "Fehlerbehebungen und Verbesserungen der Zuverlässigkeit.",
        ],
      },
      el: {
        title: "Πιο γρήγορη, πιο ελαφριά και Εφαρμογές που ανοίγουν αμέσως",
        summary: "Η Stella χρησιμοποιεί πολύ λιγότερη μνήμη και απαντά πιο γρήγορα, οι Εφαρμογές ανοίγουν αμέσως πάνω από τη συνομιλία σου, οι φάκελοι δείχνουν προεπισκοπήσεις και η αναζήτηση βρίσκει ό,τι περιγράφεις.",
        highlights: [
          { title: "Πιο γρήγορη και πιο ελαφριά", text: "Η Stella χρησιμοποιεί πολύ λιγότερη μνήμη όταν είναι σε αδράνεια και απαντά πιο γρήγορα." },
          { title: "Εφαρμογές αμέσως", text: "Άνοιξε μια Εφαρμογή και είναι αμέσως εκεί, πάνω από τη συνομιλία σου, έτοιμη για χρήση. Στείλε ένα μήνυμα στη Stella και η Εφαρμογή παραμερίζει για να δεις την απάντηση." },
          { title: "Δες τους φακέλους σου", text: "Οι φάκελοι ανοίγουν ως πλέγμα προεπισκοπήσεων: φωτογραφίες, η πρώτη σελίδα κάθε PDF και βίντεο με σήμα αναπαραγωγής. Άνοιξε οποιοδήποτε αρχείο χωρίς να φύγεις από τη Stella." },
          { title: "Αναζήτηση που σε καταλαβαίνει", text: "Βρες παλιές συνομιλίες και αρχεία περιγράφοντάς τα, όχι μόνο με τις ακριβείς λέξεις." },
          { title: "Ανώνυμα σχόλια", text: "Μια νέα επιλογή στην «Αποστολή σχολίων» παραλείπει το όνομα και το email σου." },
          "Διορθώσεις σφαλμάτων και βελτιώσεις αξιοπιστίας.",
        ],
      },
      es: {
        title: "Más rápida, más ligera y Apps que se abren al instante",
        summary: "Stella usa mucha menos memoria y responde más rápido, las Apps se abren al instante sobre tu chat, las carpetas muestran vistas previas y la búsqueda encuentra lo que describes.",
        highlights: [
          { title: "Más rápida y ligera", text: "Stella usa mucha menos memoria cuando está en reposo y responde más rápido." },
          { title: "Apps al instante", text: "Abre una App y aparece sobre tu chat, lista para usar. Envía un mensaje a Stella y la App se aparta para que veas la respuesta." },
          { title: "Tus carpetas a la vista", text: "Las carpetas se abren como una cuadrícula de vistas previas: fotos, la primera página de cada PDF y vídeos marcados con un icono de reproducción. Abre cualquier archivo sin salir de Stella." },
          { title: "Una búsqueda que te entiende", text: "Encuentra conversaciones y archivos anteriores describiéndolos, no solo con las palabras exactas." },
          { title: "Comentarios anónimos", text: "Una nueva opción en «Enviar comentarios» deja fuera tu nombre y tu correo electrónico." },
          "Correcciones de errores y mejoras de fiabilidad.",
        ],
      },
      fi: {
        title: "Nopeampi, kevyempi ja heti aukeavat sovellukset",
        summary: "Stella käyttää paljon vähemmän muistia ja vastaa nopeammin, sovellukset aukeavat heti keskustelusi päälle, kansiot näyttävät esikatselut ja haku löytää sen, mitä kuvailet.",
        highlights: [
          { title: "Nopeampi ja kevyempi", text: "Stella käyttää joutokäynnillä paljon vähemmän muistia ja vastaa nopeammin." },
          { title: "Sovellukset aukeavat heti", text: "Avaa sovellus, ja se on heti keskustelusi päällä käyttövalmiina. Lähetä Stellalle viesti, niin sovellus siirtyy sivuun ja näet vastauksen." },
          { title: "Näe kansiosi", text: "Kansiot aukeavat esikatseluruudukkona: valokuvat, jokaisen PDF:n ensimmäinen sivu ja videot toistomerkillä. Avaa mikä tahansa tiedosto poistumatta Stellasta." },
          { title: "Haku, joka ymmärtää sinua", text: "Löydä aiemmat keskustelut ja tiedostot kuvailemalla niitä, ei vain tarkoilla sanoilla." },
          { title: "Palautetta nimettömänä", text: "Uusi vaihtoehto kohdassa ”Lähetä palautetta” jättää nimesi ja sähköpostiosoitteesi pois." },
          "Virhekorjauksia ja parempaa luotettavuutta.",
        ],
      },
      fr: {
        title: "Plus rapide, plus léger, et des Apps qui s'ouvrent instantanément",
        summary: "Stella utilise beaucoup moins de mémoire et répond plus vite, les Apps s'ouvrent instantanément par-dessus ta conversation, les dossiers affichent des aperçus et la recherche trouve ce que tu décris.",
        highlights: [
          { title: "Plus rapide et plus léger", text: "Stella utilise beaucoup moins de mémoire au repos et répond plus vite." },
          { title: "Des Apps instantanées", text: "Ouvre une App et elle est là, par-dessus ta conversation, prête à l'emploi. Envoie un message à Stella et l'App s'écarte pour que tu voies la réponse." },
          { title: "Tes dossiers en aperçu", text: "Les dossiers s'ouvrent en grille d'aperçus : photos, première page de chaque PDF et vidéos marquées d'un badge de lecture. Ouvre n'importe quel fichier sans quitter Stella." },
          { title: "Une recherche qui te comprend", text: "Retrouve tes anciennes conversations et tes fichiers en les décrivant, pas seulement avec les mots exacts." },
          { title: "Avis anonyme", text: "Une nouvelle option dans « Envoyer un avis » laisse de côté ton nom et ton adresse e-mail." },
          "Corrections de bugs et fiabilité améliorée.",
        ],
      },
      he: {
        title: "מהירה יותר, קלה יותר, ואפליקציות שנפתחות מיד",
        summary: "Stella צורכת הרבה פחות זיכרון ומגיבה מהר יותר, אפליקציות נפתחות מיד מעל הצ'אט, תיקיות מציגות תצוגות מקדימות, והחיפוש מוצא את מה שמתארים לו.",
        highlights: [
          { title: "מהירה וקלה יותר", text: "Stella צורכת הרבה פחות זיכרון כשהיא במצב המתנה, ומגיבה מהר יותר." },
          { title: "אפליקציות שנפתחות מיד", text: "פותחים אפליקציה והיא מופיעה מיד מעל הצ'אט, מוכנה לשימוש. שולחים הודעה ל-Stella והאפליקציה זזה הצידה כדי שאפשר יהיה לראות את התשובה." },
          { title: "לראות את התיקיות", text: "תיקיות נפתחות כרשת של תצוגות מקדימות: תמונות, העמוד הראשון של כל PDF וסרטונים עם סימן הפעלה. אפשר לפתוח כל קובץ בלי לצאת מ-Stella." },
          { title: "חיפוש שמבין אותך", text: "מוצאים שיחות וקבצים קודמים לפי תיאור, ולא רק לפי המילים המדויקות." },
          { title: "משוב אנונימי", text: "אפשרות חדשה ב\"שלח משוב\" משמיטה את השם ואת כתובת האימייל שלך." },
          "תיקוני באגים ושיפורי אמינות.",
        ],
      },
      hi: {
        title: "ज़्यादा तेज़, ज़्यादा हल्की, और तुरंत खुलने वाले ऐप्स",
        summary: "Stella अब बहुत कम मेमोरी इस्तेमाल करती है और तेज़ी से जवाब देती है, ऐप्स आपकी चैट के ऊपर तुरंत खुलते हैं, फ़ोल्डर प्रीव्यू दिखाते हैं, और सर्च वह ढूँढ लेता है जिसका आप वर्णन करते हैं।",
        highlights: [
          { title: "ज़्यादा तेज़ और हल्की", text: "खाली बैठे होने पर Stella अब बहुत कम मेमोरी इस्तेमाल करती है और तेज़ी से जवाब देती है।" },
          { title: "ऐप्स तुरंत खुलते हैं", text: "कोई ऐप खोलें और वह तुरंत आपकी चैट के ऊपर इस्तेमाल के लिए तैयार मिलेगा। Stella को मैसेज भेजें, तो ऐप किनारे हो जाता है ताकि आप जवाब देख सकें।" },
          { title: "अपने फ़ोल्डर देखें", text: "फ़ोल्डर प्रीव्यू के ग्रिड के रूप में खुलते हैं: फ़ोटो, हर PDF का पहला पेज, और प्ले बैज वाले वीडियो। Stella छोड़े बिना कोई भी फ़ाइल खोलें।" },
          { title: "आपको समझने वाला सर्च", text: "पुरानी बातचीत और फ़ाइलें सिर्फ़ सटीक शब्दों से नहीं, बल्कि उनका वर्णन करके ढूँढें।" },
          { title: "गुमनाम रूप से फ़ीडबैक भेजें", text: "\"प्रतिक्रिया भेजें\" में एक नया विकल्प आपका नाम और ईमेल शामिल नहीं करता।" },
          "बग फ़िक्स और विश्वसनीयता में सुधार।",
        ],
      },
      hu: {
        title: "Gyorsabb, könnyebb, és azonnal nyíló alkalmazások",
        summary: "A Stella sokkal kevesebb memóriát használ és gyorsabban válaszol, az alkalmazások azonnal megnyílnak a csevegésed fölött, a mappák előnézeteket mutatnak, a keresés pedig megtalálja, amit leírsz.",
        highlights: [
          { title: "Gyorsabb és könnyebb", text: "A Stella üresjáratban sokkal kevesebb memóriát használ, és gyorsabban válaszol." },
          { title: "Azonnal nyíló alkalmazások", text: "Nyiss meg egy alkalmazást, és máris ott van a csevegésed fölött, használatra készen. Küldj üzenetet a Stellának, és az alkalmazás félreáll, hogy lásd a választ." },
          { title: "Lásd a mappáidat", text: "A mappák előnézetek rácsaként nyílnak meg: fotók, minden PDF első oldala és lejátszásjelzéssel ellátott videók. Bármelyik fájlt megnyithatod a Stella elhagyása nélkül." },
          { title: "Keresés, amely megért", text: "Korábbi beszélgetéseket és fájlokat úgy is megtalálsz, hogy leírod őket, nem csak a pontos szavakkal." },
          { title: "Névtelen visszajelzés", text: "A „Visszajelzés küldése” új lehetősége kihagyja a neved és az e-mail-címed." },
          "Hibajavítások és megbízhatósági fejlesztések.",
        ],
      },
      id: {
        title: "Lebih cepat, lebih ringan, dan Aplikasi yang langsung terbuka",
        summary: "Stella memakai jauh lebih sedikit memori dan merespons lebih cepat, Aplikasi langsung terbuka di atas chatmu, folder menampilkan pratinjau, dan pencarian menemukan apa yang kamu gambarkan.",
        highlights: [
          { title: "Lebih cepat dan ringan", text: "Stella memakai jauh lebih sedikit memori saat menganggur dan merespons lebih cepat." },
          { title: "Aplikasi langsung terbuka", text: "Buka Aplikasi dan langsung muncul di atas chatmu, siap dipakai. Kirim pesan ke Stella dan Aplikasi akan menyingkir agar kamu bisa melihat jawabannya." },
          { title: "Lihat foldermu", text: "Folder terbuka sebagai kisi pratinjau: foto, halaman pertama setiap PDF, dan video bertanda lencana putar. Buka file apa pun tanpa meninggalkan Stella." },
          { title: "Pencarian yang memahamimu", text: "Temukan percakapan dan file lama dengan menggambarkannya, bukan hanya dengan kata yang persis." },
          { title: "Kirim masukan secara anonim", text: "Opsi baru di \"Kirim masukan\" tidak menyertakan nama dan emailmu." },
          "Perbaikan bug dan peningkatan keandalan.",
        ],
      },
      it: {
        title: "Più veloce, più leggera e App che si aprono all'istante",
        summary: "Stella usa molta meno memoria e risponde più in fretta, le App si aprono all'istante sopra la chat, le cartelle mostrano le anteprime e la ricerca trova ciò che descrivi.",
        highlights: [
          { title: "Più veloce e leggera", text: "Stella usa molta meno memoria quando è inattiva e risponde più in fretta." },
          { title: "App all'istante", text: "Apri un'App ed è subito lì sopra la chat, pronta all'uso. Invia un messaggio a Stella e l'App si sposta di lato per farti vedere la risposta." },
          { title: "Le tue cartelle in anteprima", text: "Le cartelle si aprono come una griglia di anteprime: foto, la prima pagina di ogni PDF e video segnati con un'icona di riproduzione. Apri qualsiasi file senza uscire da Stella." },
          { title: "Una ricerca che ti capisce", text: "Trova conversazioni e file passati descrivendoli, non solo con le parole esatte." },
          { title: "Feedback anonimo", text: "Una nuova opzione in «Invia feedback» omette il tuo nome e la tua email." },
          "Correzioni di bug e maggiore affidabilità.",
        ],
      },
      ja: {
        title: "より速く、より軽く、アプリはすぐに開く",
        summary: "Stella はメモリの使用量が大幅に減り、応答も速くなりました。アプリはチャットの上にすぐ開き、フォルダはプレビューで表示され、検索は説明するだけで見つかります。",
        highlights: [
          { title: "より速く、より軽く", text: "待機中の Stella のメモリ使用量が大幅に減り、応答も速くなりました。" },
          { title: "アプリがすぐに開く", text: "アプリを開くと、チャットの上にすぐ表示され、そのまま使えます。Stella にメッセージを送ると、返信が見えるようにアプリが脇に寄ります。" },
          { title: "フォルダをひと目で", text: "フォルダはプレビューのグリッドで開きます。写真、各 PDF の最初のページ、再生バッジ付きの動画が並びます。Stella から離れずにどのファイルも開けます。" },
          { title: "意味がわかる検索", text: "過去の会話やファイルを、正確な言葉だけでなく、内容を説明して探せます。" },
          { title: "匿名でフィードバック", text: "「フィードバックを送る」の新しいオプションで、名前とメールアドレスを含めずに送れます。" },
          "バグの修正と信頼性の向上。",
        ],
      },
      ko: {
        title: "더 빠르고 가벼워졌고, 앱이 바로 열려요",
        summary: "Stella가 메모리를 훨씬 적게 쓰고 더 빠르게 응답해요. 앱은 채팅 위에 바로 열리고, 폴더는 미리보기로 보이며, 검색은 설명만으로 찾아 줘요.",
        highlights: [
          { title: "더 빠르고 가볍게", text: "쉬고 있을 때 Stella가 쓰는 메모리가 훨씬 줄었고, 응답도 더 빨라졌어요." },
          { title: "앱이 바로 열려요", text: "앱을 열면 채팅 위에 바로 나타나 곧바로 쓸 수 있어요. Stella에게 메시지를 보내면 답변이 보이도록 앱이 옆으로 비켜나요." },
          { title: "폴더를 한눈에", text: "폴더가 미리보기 격자로 열려요. 사진, 각 PDF의 첫 페이지, 재생 배지가 붙은 동영상이 보여요. Stella를 떠나지 않고 어떤 파일이든 열 수 있어요." },
          { title: "나를 이해하는 검색", text: "정확한 단어가 아니어도, 설명만으로 지난 대화와 파일을 찾을 수 있어요." },
          { title: "익명으로 피드백 보내기", text: "'피드백 보내기'의 새 옵션을 쓰면 이름과 이메일 없이 보낼 수 있어요." },
          "버그 수정 및 안정성 개선.",
        ],
      },
      nb: {
        title: "Raskere, lettere og apper som åpnes med en gang",
        summary: "Stella bruker langt mindre minne og svarer raskere, apper åpnes med en gang over chatten, mapper viser forhåndsvisninger, og søket finner det du beskriver.",
        highlights: [
          { title: "Raskere og lettere", text: "Stella bruker langt mindre minne i hvilemodus og svarer raskere." },
          { title: "Apper åpnes med en gang", text: "Åpne en app, og den ligger rett over chatten, klar til bruk. Send Stella en melding, så flytter appen seg til side slik at du ser svaret." },
          { title: "Se mappene dine", text: "Mapper åpnes som et rutenett med forhåndsvisninger: bilder, første side av hver PDF og videoer merket med et avspillingsmerke. Åpne hvilken som helst fil uten å forlate Stella." },
          { title: "Søk som forstår deg", text: "Finn tidligere samtaler og filer ved å beskrive dem, ikke bare med de nøyaktige ordene." },
          { title: "Send tilbakemelding anonymt", text: "Et nytt valg i «Send tilbakemelding» utelater navnet og e-postadressen din." },
          "Feilrettinger og bedre pålitelighet.",
        ],
      },
      nl: {
        title: "Sneller, lichter en Apps die meteen openen",
        summary: "Stella gebruikt veel minder geheugen en reageert sneller, Apps openen meteen boven je chat, mappen tonen voorbeelden en zoeken vindt wat je beschrijft.",
        highlights: [
          { title: "Sneller en lichter", text: "Stella gebruikt veel minder geheugen als ze niets doet, en reageert sneller." },
          { title: "Apps openen meteen", text: "Open een App en hij staat meteen boven je chat, klaar voor gebruik. Stuur Stella een bericht en de App gaat opzij zodat je het antwoord ziet." },
          { title: "Zie je mappen", text: "Mappen openen als een raster met voorbeelden: foto's, de eerste pagina van elke pdf en video's met een afspeelsymbool. Open elk bestand zonder Stella te verlaten." },
          { title: "Zoeken dat je begrijpt", text: "Vind eerdere gesprekken en bestanden door ze te beschrijven, niet alleen met de exacte woorden." },
          { title: "Anoniem feedback sturen", text: "Een nieuwe optie in 'Feedback sturen' laat je naam en e-mailadres weg." },
          "Bugfixes en betere betrouwbaarheid.",
        ],
      },
      pl: {
        title: "Szybciej, lżej i aplikacje, które otwierają się od razu",
        summary: "Stella zużywa znacznie mniej pamięci i odpowiada szybciej, aplikacje otwierają się od razu nad czatem, foldery pokazują podglądy, a wyszukiwanie znajduje to, co opiszesz.",
        highlights: [
          { title: "Szybciej i lżej", text: "Stella zużywa znacznie mniej pamięci w bezczynności i odpowiada szybciej." },
          { title: "Aplikacje od razu", text: "Otwórz aplikację, a pojawi się od razu nad Twoim czatem, gotowa do użycia. Wyślij Stelli wiadomość, a aplikacja odsunie się na bok i pokaże odpowiedź." },
          { title: "Podgląd folderów", text: "Foldery otwierają się jako siatka podglądów: zdjęcia, pierwsza strona każdego PDF-a i filmy oznaczone ikoną odtwarzania. Otwórz dowolny plik bez wychodzenia ze Stelli." },
          { title: "Wyszukiwanie, które Cię rozumie", text: "Znajduj wcześniejsze rozmowy i pliki, opisując je, a nie tylko wpisując dokładne słowa." },
          { title: "Anonimowa opinia", text: "Nowa opcja w „Wyślij opinię” pomija Twoje imię i adres e-mail." },
          "Poprawki błędów i większa niezawodność.",
        ],
      },
      pt: {
        title: "Mais rápida, mais leve e Apps que abrem na hora",
        summary: "A Stella usa muito menos memória e responde mais rápido, os Apps abrem na hora sobre o seu chat, as pastas mostram prévias e a busca encontra o que você descreve.",
        highlights: [
          { title: "Mais rápida e mais leve", text: "A Stella usa muito menos memória quando está ociosa e responde mais rápido." },
          { title: "Apps na hora", text: "Abra um App e ele aparece sobre o seu chat, pronto para usar. Envie uma mensagem para a Stella e o App sai da frente para você ver a resposta." },
          { title: "Veja suas pastas", text: "As pastas abrem como uma grade de prévias: fotos, a primeira página de cada PDF e vídeos marcados com um selo de reprodução. Abra qualquer arquivo sem sair da Stella." },
          { title: "Uma busca que entende você", text: "Encontre conversas e arquivos anteriores descrevendo-os, não só pelas palavras exatas." },
          { title: "Comentário anônimo", text: "Uma nova opção em \"Enviar comentário\" deixa de fora seu nome e seu e-mail." },
          "Correções de bugs e melhorias de confiabilidade.",
        ],
      },
      ro: {
        title: "Mai rapidă, mai ușoară și aplicații care se deschid instant",
        summary: "Stella folosește mult mai puțină memorie și răspunde mai repede, aplicațiile se deschid instant peste chat, folderele arată previzualizări, iar căutarea găsește ce descrii.",
        highlights: [
          { title: "Mai rapidă și mai ușoară", text: "Stella folosește mult mai puțină memorie când stă inactivă și răspunde mai repede." },
          { title: "Aplicații instant", text: "Deschide o aplicație și e chiar acolo, peste chat, gata de folosit. Trimite-i un mesaj Stellei și aplicația se dă la o parte ca să vezi răspunsul." },
          { title: "Vezi-ți folderele", text: "Folderele se deschid ca o grilă de previzualizări: fotografii, prima pagină a fiecărui PDF și videoclipuri marcate cu o insignă de redare. Deschide orice fișier fără să părăsești Stella." },
          { title: "O căutare care te înțelege", text: "Găsește conversații și fișiere mai vechi descriindu-le, nu doar după cuvintele exacte." },
          { title: "Feedback anonim", text: "O nouă opțiune în „Trimite feedback” îți omite numele și adresa de e-mail." },
          "Remedieri de erori și fiabilitate îmbunătățită.",
        ],
      },
      ru: {
        title: "Быстрее, легче и приложения, которые открываются мгновенно",
        summary: "Stella расходует гораздо меньше памяти и отвечает быстрее, приложения мгновенно открываются поверх чата, папки показывают превью, а поиск находит то, что вы описываете.",
        highlights: [
          { title: "Быстрее и легче", text: "В режиме ожидания Stella расходует гораздо меньше памяти и отвечает быстрее." },
          { title: "Приложения открываются мгновенно", text: "Откройте приложение, и оно сразу появится поверх чата, готовое к работе. Отправьте Stella сообщение, и приложение отойдёт в сторону, чтобы вы увидели ответ." },
          { title: "Папки с превью", text: "Папки открываются сеткой превью: фотографии, первая страница каждого PDF и видео со значком воспроизведения. Открывайте любой файл, не выходя из Stella." },
          { title: "Поиск, который вас понимает", text: "Находите прошлые разговоры и файлы, описывая их, а не только по точным словам." },
          { title: "Анонимный отзыв", text: "Новый вариант в «Отправить отзыв» не передаёт ваше имя и адрес электронной почты." },
          "Исправления ошибок и повышение надёжности.",
        ],
      },
      sv: {
        title: "Snabbare, lättare och appar som öppnas direkt",
        summary: "Stella använder mycket mindre minne och svarar snabbare, appar öppnas direkt ovanpå chatten, mappar visar förhandsvisningar och sökningen hittar det du beskriver.",
        highlights: [
          { title: "Snabbare och lättare", text: "Stella använder mycket mindre minne i viloläge och svarar snabbare." },
          { title: "Appar öppnas direkt", text: "Öppna en app så ligger den direkt ovanpå chatten, redo att användas. Skicka ett meddelande till Stella så flyttar sig appen åt sidan så att du ser svaret." },
          { title: "Se dina mappar", text: "Mappar öppnas som ett rutnät av förhandsvisningar: foton, första sidan i varje PDF och videor märkta med en uppspelningsikon. Öppna vilken fil som helst utan att lämna Stella." },
          { title: "Sökning som förstår dig", text: "Hitta tidigare konversationer och filer genom att beskriva dem, inte bara med de exakta orden." },
          { title: "Skicka feedback anonymt", text: "Ett nytt alternativ i ”Skicka feedback” utelämnar ditt namn och din e-postadress." },
          "Buggfixar och förbättrad tillförlitlighet.",
        ],
      },
      th: {
        title: "เร็วขึ้น เบาขึ้น และแอปที่เปิดได้ทันที",
        summary: "Stella ใช้หน่วยความจำน้อยลงมากและตอบเร็วขึ้น แอปเปิดขึ้นทันทีเหนือแชทของคุณ โฟลเดอร์แสดงภาพตัวอย่าง และการค้นหาเจอสิ่งที่คุณอธิบาย",
        highlights: [
          { title: "เร็วขึ้นและเบาขึ้น", text: "Stella ใช้หน่วยความจำน้อยลงมากขณะไม่ได้ทำงาน และตอบได้เร็วขึ้น" },
          { title: "แอปเปิดได้ทันที", text: "เปิดแอปแล้วแอปจะขึ้นมาเหนือแชทของคุณทันที พร้อมใช้งาน ส่งข้อความถึง Stella แล้วแอปจะหลบไปด้านข้างให้คุณเห็นคำตอบ" },
          { title: "ดูโฟลเดอร์ของคุณ", text: "โฟลเดอร์เปิดเป็นตารางภาพตัวอย่าง: รูปภาพ หน้าแรกของ PDF แต่ละไฟล์ และวิดีโอที่มีป้ายปุ่มเล่น เปิดไฟล์ใดก็ได้โดยไม่ต้องออกจาก Stella" },
          { title: "การค้นหาที่เข้าใจคุณ", text: "ค้นหาบทสนทนาและไฟล์เก่าๆ ได้ด้วยการอธิบาย ไม่ใช่แค่คำที่ตรงกันเท่านั้น" },
          { title: "ส่งความคิดเห็นโดยไม่ระบุตัวตน", text: "ตัวเลือกใหม่ใน \"ส่งความคิดเห็น\" จะไม่แนบชื่อและอีเมลของคุณ" },
          "แก้ไขข้อบกพร่องและปรับปรุงความเสถียร",
        ],
      },
      tr: {
        title: "Daha hızlı, daha hafif ve anında açılan uygulamalar",
        summary: "Stella çok daha az bellek kullanıyor ve daha hızlı yanıt veriyor; uygulamalar sohbetinin üzerinde anında açılıyor, klasörler önizleme gösteriyor ve arama tarif ettiğin şeyi buluyor.",
        highlights: [
          { title: "Daha hızlı ve daha hafif", text: "Stella boşta beklerken çok daha az bellek kullanıyor ve daha hızlı yanıt veriyor." },
          { title: "Anında açılan uygulamalar", text: "Bir uygulama aç, hemen sohbetinin üzerinde kullanıma hazır olsun. Stella'ya bir mesaj gönder, yanıtı görebilmen için uygulama kenara çekilsin." },
          { title: "Klasörlerini gör", text: "Klasörler önizleme ızgarası olarak açılır: fotoğraflar, her PDF'in ilk sayfası ve oynatma rozetiyle işaretlenmiş videolar. Stella'dan çıkmadan istediğin dosyayı aç." },
          { title: "Seni anlayan arama", text: "Geçmiş sohbetleri ve dosyaları yalnızca tam kelimelerle değil, tarif ederek bul." },
          { title: "Anonim geri bildirim", text: "\"Geri bildirim gönder\" içindeki yeni bir seçenek adını ve e-posta adresini dışarıda bırakır." },
          "Hata düzeltmeleri ve güvenilirlik iyileştirmeleri.",
        ],
      },
      vi: {
        title: "Nhanh hơn, nhẹ hơn và Ứng dụng mở tức thì",
        summary: "Stella dùng ít bộ nhớ hơn nhiều và phản hồi nhanh hơn, Ứng dụng mở tức thì ngay trên cuộc trò chuyện, thư mục hiển thị bản xem trước và tìm kiếm tìm ra thứ bạn mô tả.",
        highlights: [
          { title: "Nhanh hơn, nhẹ hơn", text: "Stella dùng ít bộ nhớ hơn nhiều khi đang rảnh và phản hồi nhanh hơn." },
          { title: "Ứng dụng mở tức thì", text: "Mở một Ứng dụng và nó hiện ngay trên cuộc trò chuyện, sẵn sàng để dùng. Gửi tin nhắn cho Stella và Ứng dụng sẽ tránh sang một bên để bạn thấy câu trả lời." },
          { title: "Xem thư mục của bạn", text: "Thư mục mở ra dưới dạng lưới bản xem trước: ảnh, trang đầu của mỗi tệp PDF và video có huy hiệu phát. Mở bất kỳ tệp nào mà không cần rời Stella." },
          { title: "Tìm kiếm hiểu bạn", text: "Tìm lại các cuộc trò chuyện và tệp trước đây bằng cách mô tả chúng, không chỉ bằng đúng từ ngữ." },
          { title: "Gửi phản hồi ẩn danh", text: "Một tùy chọn mới trong \"Gửi phản hồi\" sẽ bỏ tên và email của bạn." },
          "Sửa lỗi và cải thiện độ ổn định.",
        ],
      },
      "zh-Hans": {
        title: "更快、更轻，应用即开即用",
        summary: "Stella 占用的内存大幅减少，响应更快；应用在聊天上方即时打开，文件夹显示预览，搜索能按你的描述找到内容。",
        highlights: [
          { title: "更快、更轻", text: "Stella 闲置时占用的内存大幅减少，响应也更快。" },
          { title: "应用即开即用", text: "打开一个应用，它会立即出现在聊天上方，随时可用。给 Stella 发消息时，应用会让到一旁，方便你看到回复。" },
          { title: "一眼看清文件夹", text: "文件夹以预览网格打开：照片、每个 PDF 的第一页，以及带播放标记的视频。无需离开 Stella 即可打开任何文件。" },
          { title: "懂你的搜索", text: "通过描述来找到过去的对话和文件，而不只靠精确的字词。" },
          { title: "匿名发送反馈", text: "“发送反馈”中的新选项不会附上你的姓名和邮箱。" },
          "错误修复和可靠性改进。",
        ],
      },
      "zh-Hant": {
        title: "更快、更輕巧，應用程式即開即用",
        summary: "Stella 使用的記憶體大幅減少，回應更快；應用程式在聊天上方即時開啟，資料夾顯示預覽，搜尋能依你的描述找到內容。",
        highlights: [
          { title: "更快、更輕巧", text: "Stella 閒置時使用的記憶體大幅減少，回應也更快。" },
          { title: "應用程式即開即用", text: "開啟應用程式，它會立即出現在聊天上方，隨時可用。傳訊息給 Stella 時，應用程式會讓到一旁，方便你看到回覆。" },
          { title: "一眼看清資料夾", text: "資料夾以預覽網格開啟：照片、每個 PDF 的第一頁，以及帶有播放標記的影片。不必離開 Stella 就能開啟任何檔案。" },
          { title: "懂你的搜尋", text: "透過描述找到過去的對話和檔案，而不只靠精確的字詞。" },
          { title: "匿名傳送回饋", text: "「傳送回饋」中的新選項不會附上你的姓名和電子郵件。" },
          "錯誤修正與可靠性改善。",
        ],
      },
    },
  },
  {
    date: "2026-12-06",
    release: 90.2,
    at: "2026-12-06T16:23:34.347Z",
    title: "Updates go through again",
    summary: "If Stella stopped taking updates on your computer and kept saying a new version wouldn't start, it updates again.",
    tags: ["Fixes"],
    highlights: [
      {
        title: "Updates go through again",
        text: "Some computers kept saying a new version of Stella wouldn't start and stayed on an older one. They now update to the latest version on their own.",
      },
    ],
  },
  {
    date: "2026-12-06",
    release: 90.1,
    at: "2026-12-06T13:59:37.776Z",
    title: "Stella keeps working through an update",
    summary: "If Stella updates while it's replying, the computer doing the work keeps showing it's still working, and links in Views open again.",
    tags: ["Fixes"],
    highlights: [
      {
        title: "Keeps working through an update",
        text: "If Stella updates and relaunches in the middle of a reply, the computer doing the work keeps showing that Stella is working until the reply is done.",
      },
    ],
    more: [
      "Links in Views open again, and a link to a file in your Drive opens its preview.",
      "A prompt you answer for your whole account on one device, like the Claude sync notice or Connect your plan, stays closed on every device.",
      "A change that can't be installed no longer shows an Update button that does nothing.",
      "When an update merges with changes you made to Stella, it keeps what those changes were for.",
      "A message sent from another device while you press Stop is kept and answered.",
      "Your welcome-back summary waits for everything that arrived while you were away.",
    ],
  },
  {
    date: "2026-12-06",
    release: 90,
    at: "2026-12-06T11:21:04.608Z",
    title: "No lost messages, and one Update button",
    summary: "A message you send while Stella is thinking is never lost, Notifications gather everything that's ready behind a single Update, and updates no longer get stuck.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      {
        title: "No lost messages",
        text: "A message you send while Stella is still thinking always gets through, even if you stop the reply or it fails, and it never stays stuck as sending.",
      },
      {
        title: "One Update button",
        text: "Notifications show a single Update for everything that's ready, only when something is waiting on you. If you press Update while changes are still being prepared, Stella remembers and brings them in when they're ready.",
      },
    ],
    more: [
      "Updates no longer get stuck when a stray file is in the way.",
      "Buttons, cards and fields inside interactive replies are easier to see in light, dark and every Look.",
      "Gemini replies through your Google plan try once more on their own and never show a raw error.",
      "Your Drive folder keeps every file safe when a sync is interrupted or two copies conflict.",
    ],
  },
  {
    date: "2026-12-05",
    release: 89,
    at: "2026-12-06T03:01:33.000Z",
    title: "Charts and buttons in your chat, and post-quantum security",
    summary: "Stella's replies can carry a live chart and buttons you tap to answer, your Drive is also a folder on your computer, and updates, sign-ins and secrets are protected with post-quantum cryptography.",
    tags: ["New", "Improvements"],
    demos: [
      { id: "inline-views", label: "A reply about Lisbon fares carries a live bar chart: pointing at October shows its fare, and tapping Watch October marks it picked and sends it as the answer." },
    ],
    highlights: [
      {
        title: "Charts and buttons in your chat",
        text: "When an answer compares a few numbers, Stella draws a live chart right in its reply, and a quick question comes with buttons you tap to answer. Your pick stays marked on all your devices.",
        demo: "inline-views",
      },
      "Updates, sign-ins, the links between your devices and your saved secrets are now also protected by post-quantum cryptography, so they stay safe against future quantum computers.",
      "Your Stella Drive is also a folder on your computer, .stella/drive in your home folder, kept in sync both ways: add, change or delete a file there and your Drive follows on every device.",
    ],
    more: ["When you've scrolled up, a new reply's preview shows in a solid bubble that's easy to read."],
  },  {
    date: "2026-12-05",
    release: 88,
    at: "2026-12-06T00:16:54.000Z",
    title: "Tasks you can watch, and a model switch when you hit a limit",
    summary: "Each running task draws its work as a stroke of ink in Activity, Stella offers to switch models when a Claude or Gemini model reaches its limit, and ChatGPT plan sign-ins renew on their own.",
    tags: ["New", "Improvements", "Fixes"],
    demos: [
      { id: "activity-ink", label: "Three tasks in Activity, sped up about 50 times: a burst of work swells its stroke, steady work flows evenly, and a task waiting on you trails off into dots." },
      { id: "model-switch", label: "A reply pauses at the Claude plan's Opus limit; Continue with Sonnet carries the same reply on, without sending the message again." },
    ],
    highlights: [
      {
        title: "Watch your tasks work",
        text: "Each running task in Activity draws its last few minutes as a stroke of ink: a burst of work swells it, steady work flows evenly, and quiet stretches thin to a straight hairline, with dots while a task waits on you.",
        demo: "activity-ink",
      },
      {
        title: "Switch models in one click",
        text: "When a Claude or Gemini model reaches its limit, Stella asks before switching: carry on with another model your plan still has room for in one click, or wait for the limit to reset.",
        demo: "model-switch",
      },
      "ChatGPT plan sign-ins renew on their own when they run out, and Stella tells you plainly when you need to sign in again.",
    ],
    more: [
      "On Claude plans where Fable would be charged as extra usage credits, Stella no longer offers it, so you're never charged by surprise.",
      "Escape closes the Models menu, clearing its search first.",
      "On Windows, the first start after an update is faster.",
    ],
  },  {
    date: "2026-12-05",
    release: 87,
    at: "2026-12-05T13:08:31.000Z",
    title: "\"Hey Stella\", and a desktop that opens instantly",
    summary: "Say \"Hey Stella\" to start talking hands-free, Stella opens on its last screen at once, and you can drop text from any app into a chat.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      "Say \"Hey Stella\" to start talking without touching anything, on Mac, Windows and Linux. In Settings you can make it start dictation instead.",
      "Stella opens straight onto your last screen and your chat is ready from the first frame, instead of loading in pieces.",
      "Drag text from any app into a chat and it lands in the message box. A long piece of text becomes an attachment.",
      "Music has a Start button, a timeline you can scrub, and a library of every song made for you, so you can play any of them again.",
    ],
    more: [
      "Each running task shows one live line about what it's doing, plus a trace of its last few minutes, instead of a checklist.",
      "Files opens on the files you actually open. Code, logs, archives and programs move to Other files and search.",
      "Dictation on Windows and Linux starts faster, and its bubble grows smoothly while you talk.",
      "Views open faster, and big views no longer hit their size limit.",
      "When Stella changes itself, it tries the change in a draft copy that runs on your own AI before you update.",
      "Stella asks once before its first automatic Computer cleanup or Memory upkeep.",
      "File uploads work in your own Chrome when Stella uses it.",
      "An update that arrives while Stella is minimized keeps it minimized, and one that arrives while it's behind other windows keeps it there.",
      "Stella uses less memory and power, and hands its graphics memory back after it's been hidden for a while.",
      "What's New shows each demo under the change it's about.",
      "The Meet Stella guide that welcomes new users has been redesigned, and you can try Stella right from it.",
    ],
  },  {
    date: "2026-12-04",
    release: 86,
    at: "2026-12-04T19:19:50.245Z",
    title: "Music, made for you as you listen",
    summary: "A new built-in Music app plays songs Stella makes in the genres you pick, Windows opens faster after an update, and big files in cloud tasks save reliably.",
    tags: ["New", "Improvements", "Fixes"],
    highlights: [
      "Music is a new built-in app: pick a genre and Stella keeps making and playing new songs in it, with a field that moves with the music.",
      "Music plays from your system's media controls, so the title shows there and Next skips to a song that's already made.",
      "On Windows, Stella opens in a few seconds after an update instead of rebuilding itself first.",
    ],
    more: [
      "Single files up to 20 GB save in cloud tasks, and a save that's retried is applied only once.",
      "Email reads no longer fail when more than 100 new messages are waiting.",
      "Stella stops asking the cloud about chats from another account you were signed in to.",
    ],
  },
  {
    date: "2026-12-04",
    release: 85,
    at: "2026-12-04T15:52:03.698Z",
    title: "Faster copies between your computers, and a lighter desktop",
    summary: "Files copy between your computers on the same network much faster, glass effects and hidden windows use less of your computer, and big files in cloud tasks save in seconds.",
    tags: ["Improvements"],
    highlights: [
      "Copying a file from another of your computers on the same network uses several streams at once, so big files arrive much faster.",
      "Stella's glass effects redraw only what changed, and a hidden Stella window gives back the memory it kept for them.",
      "Big files in cloud tasks save in seconds, and a task that picks up again can start before every large file has come back.",
    ],
    more: [
      "Stella's engine includes the latest Rune and PsychoScript improvements.",
      "stella.sh lists Ubuntu 22.04 and Debian 12 as the Linux minimums.",
    ],
  },
  {
    date: "2026-12-04",
    release: 84,
    at: "2026-12-04T12:45:24.570Z",
    title: "Helpers that keep working, and Recently deleted in Drive",
    summary: "Stella's helpers do their work in code and pick up long jobs when they finish, Drive files can be deleted and restored, and dictation on this computer uses far less memory.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      "Stella's helpers, on this computer and in the cloud, now work through code: they get more done per step, start long jobs in the background and pick back up when those finish.",
      "Delete files and folders in Drive from Files or the viewer; they go to Recently deleted, where you can restore them or delete them for good.",
      "Dictation on this computer loads almost instantly and uses about 100 MB of memory, and the new voice model arrives in the background without interrupting you.",
    ],
    more: [
      "Stella installs and runs on Ubuntu 22.04, Debian 12 and Chromebooks.",
      "Cloud tasks can make Views and use Drive, just like on your computer.",
      "A View's preview in chat always matches its latest version.",
      "Web chat says plainly what it can do before you sign in, and its notices fit narrow screens.",
    ],
  },
  {
    date: "2026-12-04",
    at: "2026-12-04T11:06:05Z",
    release: 83,
    title: "Steadier updates, and your message survives sign-in",
    summary: "Updates keep your work and recover on their own, a message you send before signing in or upgrading goes through once, and the browser fills and navigates faster.",
    tags: ["Fixes", "Improvements"],
    highlights: [
      "Updates hold on to everything a merge has done, set leftovers aside instead of deleting them, and reinstall what an undone update needs, so Stella keeps starting cleanly.",
      "A message you send before signing in is sent once your account's chat opens, and upgrading or connecting a plan at the free limit carries on with your request without sending it twice.",
      "The browser fills fields in one go, waits for the right page after a click, and Linux computer use reads the screen more reliably.",
    ],
    more: [
      "A message is answered once, by one computer, even when a computer drops off and another takes over.",
      "On Windows, Stella starts with fewer system dependencies and picks up an interrupted install where it left off.",
      "Typing fast in a shared or web View keeps every letter, charts keep their labels inside, and four-column tables fit on phones.",
      "After checkout, stella.sh confirms the payment and points you back to Stella.",
    ],
  },
  {
    date: "2026-12-04",
    at: "2026-12-04T09:56:46Z",
    release: 82,
    title: "Cloud tasks in two seconds, and a much faster desktop",
    summary: "Cloud tasks start in about two seconds with a clean workspace, the desktop draws, scrolls and opens views far faster, and many small things work the way you'd expect.",
    tags: ["Improvements", "Fixes"],
    demos: [
      { id: "view-speed", label: "Two replies' View cards are pressed at once, slowed down 10 times: Stella #82 draws the View after 24 ms, before it took 250 ms." },
      { id: "cloud-start", label: "A request sent to the cloud: the reply's task card says it's starting, and 1.8 seconds after the send it's working in the cloud." },
      { id: "local-dictation", label: "Dictating in the message box; pressing stop puts the words in the box 121 ms later, transcribed on this computer." },
    ],
    highlights: [
      {
        title: "Cloud tasks in two seconds",
        text: "Cloud tasks now start in about 2 seconds with a clean workspace. Each task keeps its own files between turns, and earlier tasks' files stay searchable for 30 days after last use; keep anything permanent in Drive.",
        demo: "cloud-start",
      },
      {
        title: "Views open up to 10 times faster",
        text: "The desktop draws with less work on your graphics card, opens views up to 10 times faster, and handles big files, PDFs and long chats with far less memory.",
        demo: "view-speed",
      },
      {
        title: "Dictation on your computer",
        text: "Dictation is transcribed on this computer, so your words are in the message box a split second after you press stop.",
        demo: "local-dictation",
      },
      "No more pause after Start chatting, and on Hyprland the window keeps its layout while you resize it.",
    ],
    more: [
      "Your phone and computer talk to each other much faster, and Drive transfers between them are quicker.",
      "Cloud agents can be given a bigger container when a task needs one.",
      "The notification bell keeps every notification and opens What's new; the file viewer opens bigger; the models menu shows where Stella works.",
      "Long links wrap inside chat bubbles, dictated messages keep their files, and a message sent as a reply lands still shows Stella working.",
      "A question from Ask Stella on stella.sh opens straight in the app.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-04T04:30:40Z",
    release: 81,
    title: "Long Claude Code chats keep going, and smarter fallbacks",
    summary: "Long chats on Claude Code hand off in the background before they fill up, chats fall back to the computers you use most, and the desktop feels lighter.",
    tags: ["Fixes", "Improvements"],
    highlights: [
      "Long chats on Claude Code no longer stall while the conversation is compacted. Stella hands off in the background first.",
      "When a computer you picked is offline, Stella tries the computers you picked recently, then any online one, and the cloud only when none is online.",
      "Show Stella, attachments, and the activity board use far less CPU and memory, and Stella starts faster.",
    ],
    more: [
      "stella.sh/chat opens faster.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-04T04:08:49Z",
    release: 80,
    title: "Faster everywhere, and pasted images that just work",
    summary: "Stella starts, answers and syncs faster on your computer and in the cloud, pasted images arrive as images, and updates that clash merge quietly.",
    tags: ["Improvements", "Fixes"],
    highlights: [
      "Stella starts faster, uses less memory, and stays quiet when nothing is happening, on your computer and in the cloud.",
      "Pasted images reach Stella as images, even on a paired computer, and a message with only images shows just the images.",
      "An update that clashes with your changes is merged out of sight, then goes in like any other.",
    ],
    more: [
      "Cloud tasks start sooner, and Drive, schedules and web chat do less redundant work.",
      "Stella's own merges never run your personal git merge tools.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-04T03:49:13Z",
    release: 79,
    title: "Sent messages stay put",
    summary: "A message you send shows once, in place, and replies land below it.",
    tags: ["Fixes"],
    highlights: [
      "A message you send appears once and stays where it is, even when you send while Stella is still replying.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-04T03:00:15Z",
    release: 78,
    title: "Clear question cards and a snappier desktop",
    summary: "Questions and sign-in requests from Stella sit on solid frosted glass, web addresses you type become links, and chats, typing and views feel faster.",
    tags: ["Fixes", "Improvements"],
    highlights: [
      "Questions and secure sign-in requests above the message box are frosted glass and easy to read, never see-through.",
      "Web addresses in your own messages are links you can open.",
      "Long chats scroll more smoothly, typing feels lighter, and switching between chats is quicker.",
      "Views with lots of data, dates or numbers update much faster.",
    ],
    more: [
      "Stella's browser tabs are now described as plain tabs.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-04T00:24:45Z",
    release: 77,
    title: "What's New, one day at a time",
    summary: "What's New now groups each day's updates together, newest first, in the app and on stella.sh.",
    tags: ["Improvements"],
    highlights: [
      "What's New shows one row per day. Pick a day to see all of its updates together, newest first.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-03T23:43:41Z",
    release: 76,
    title: "Clearer schedule errors and steadier cloud tasks",
    summary: "A scheduled run that fails tells you why in one line, cloud tasks start more reliably, and the @ menu matches the rest of Stella.",
    tags: ["Fixes", "Improvements"],
    highlights: [
      "A scheduled run that fails shows its cause in one plain line, with the full error a press away, even when the schedule is paused.",
      "Cloud tasks start more reliably: a cloud computer that didn't finish getting ready is never used.",
      "The @ menu is frosted glass like every other menu.",
    ],
    more: [
      "Waiting on a Gemini sign-in now says Gemini.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-03T23:27:59Z",
    release: 75,
    title: "Updates that stay put, and an Update button you can't miss",
    summary: "An update that arrives while Stella is open now always stays, the Update button is a clear round button in the top bar, and you can turn automatic updates off.",
    tags: ["Fixes", "Improvements"],
    highlights: [
      "An update that arrives while Stella is open always stays. Before, one could slip back to the previous version.",
      "Update is now a round button in the top bar. Turn automatic updates on or off in Settings, under General.",
      "A message you dictate stays where you sent it, even when Stella answers while you're still talking.",
    ],
    more: [
      "Views keep updating after their folder is removed and made again, and Stella always gets a picture of each one.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-03T22:30:22Z",
    release: 74,
    title: "Paid plans include more",
    summary: "Paid plan limits increased.",
    tags: ["Improvements"],
    highlights: [
      "Higher limits on every paid plan.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-03T22:12:13Z",
    release: 73,
    title: "Seven new looks for Stella, one tap to try",
    summary: "Try on a whole new look for Stella from an empty chat and keep it or undo it, Stella's own model gets tasks done faster, and scrolling, dragging and typing feel smoother.",
    tags: ["New", "Improvements"],
    highlights: [
      "\"Change how Stella looks\" in an empty chat puts on a ready-made look at once: Studio, Horizon, Block World, Sketchbook, Command Center, Cozy Island or Spirit Garden.",
      "Step through the looks, then Keep the one you like or Undo back to the original. They're all under Looks in the settings menu.",
      "Tasks on Stella's own model finish faster and cost less.",
    ],
    more: [
      "Picking DeepSeek in the model menu starts it at Low effort.",
      "Dragging near the edge of a list scrolls it.",
      "On a Mac, Emoji & Symbols and dictation type straight into the field you're in.",
      "Double-clicks register reliably on Windows.",
      "Animations and scrolling are smoother on 120 Hz screens.",
    ],
  },
  {
    date: "2026-12-03",
    at: "2026-12-03T20:44:28Z",
    release: 72,
    title: "Long tasks that keep going, and notifications that know what's urgent",
    summary: "Long tasks hand off and keep working instead of stopping, Stella looks at the views she makes before showing them, and questions that need you now arrive as urgent notifications.",
    tags: ["New", "Fixes"],
    highlights: [
      "Long tasks keep going: they hand off and carry on as long as the work needs, and Stella checks in when a command goes quiet.",
      "Stella sees a picture of each view she makes, so what you get looks right the first time.",
      "A question that needs you now arrives as an urgent notification; everything else stays quiet. Turn them off in Settings with \"Notify me when Stella needs me\".",
    ],
    more: [
      "A finished helper's report always reaches the task that asked for it.",
      "Your computers stay online through sign-in refreshes and short connection drops.",
      "Stella shows up to 30 KB of a command's output.",
      "Stella's mark animates at up to 120 frames a second.",
      "A message you send always passes behind the composer as it rises.",
      "The agents board updates the moment a task changes, using less power.",
    ],
  },
  {
    date: "2026-12-02",
    at: "2026-12-03T05:26:33Z",
    release: 71,
    title: "One Download for every file, Drive folders in full",
    summary: "Every file in the viewer has one Download and one Share, Drive folders linked in chat list everything in them, and on Linux read-aloud starts with the first words.",
    tags: ["Files", "Fixes"],
    highlights: [
      "Every file in the viewer has one Download and one Share, Drive files included.",
      {
        title: "Everything in a Drive folder",
        text: "A Drive folder linked in chat opens with everything in it, however many files it holds.",
        demo: "drive-folder",
      },
      "On Linux, read-aloud starts speaking as soon as the first words arrive.",
    ],
    demos: [
      { id: "drive-folder", label: "A Drive folder linked in a reply opens in the viewer with everything in it; a photo opens from its row, and Download saves it." },
    ],
    more: [
      "Tasks in the cloud that use your Claude plan start sooner still.",
      "A file with no preview shows a simple download card, without repeating its name.",
      "The Update card looks like the replies around it and sits right under its reply.",
      "Stella uses much less CPU while tasks run.",
      "The chat keeps its place when messages load above it.",
      "A web page open inside Stella that crashes or freezes now shows \"This page stopped\" with Reload, and the rest of Stella keeps working.",
      "A voice message you send appears at once as soft stand-in words that sharpen into what you said. Retry is never cut off, and with Reduce Motion it appears without moving.",
      "On the web, the microphone button is hidden until dictation works there.",
      "What's New shows each release's time in your own time zone, including the one you just updated to.",
      "If Stella's servers hiccup while an update installs, the chat now reconnects by itself instead of spinning until you reload.",
      "Code you paste reaches Stella exactly as you typed it, and she can find anything you pasted earlier.",
      "A question Stella asked stays where she asked it after you answer.",
      "Ctrl+R, Ctrl+W and Ctrl+Q now work on Linux and Windows, and Reload starts a stuck window fresh.",
    ],
  },
  {
    date: "2026-12-02",
    at: "2026-12-03T02:58:18Z",
    release: 70,
    title: "Quicker cloud tasks, menus that open on press",
    summary: "Tasks in the cloud start working seconds sooner, menus open the moment you press, and Free chats run on DeepSeek V4.1 Flash.",
    tags: ["Speed", "Fixes"],
    demos: [
      { id: "voice-send", label: "A voice message sent from the message box shows in the chat at its full size while it's transcribed, then its words take its place." },
      { id: "look-menu", label: "In a new chat, Change how Stella looks opens a menu the moment it's pressed; picking Warm paper sends that request." },
    ],
    highlights: [
      "Tasks in the cloud start working several seconds sooner.",
      "Menus and popovers open as you press, not a click later.",
      "Free chats and every plan's tasks run on DeepSeek V4.1 Flash. Muse Ember is still in the picker.",
      {
        title: "How Stella looks, from one menu",
        text: "Change how Stella looks from one menu, which opens the moment you press it.",
        demo: "look-menu",
      },
    ],
    more: [
      "A long reply, or one that arrives after a reconnect, opens at its start.",
      "Drive links show in their final form, and folder links open as folders.",
      "When no host can serve a model, the reply ends with a plain message instead of waiting, and costs nothing.",
      "You can keep up to 300 schedules.",
      "A browser tab a task handed to you stays open when that task picks up again.",
      "Repair uses only the accounts you chose in Stella.",
      "On Linux, read-aloud is no longer silent, text copied in another app pastes into Stella, and web pages on NVIDIA graphics no longer flash an older frame.",
      "Dictation that ends without any words costs nothing.",
      {
        title: "Voice messages, steady in the chat",
        text: "A voice message you send shows in the chat at its full size while it's transcribed, and its words take its place without a jump.",
        demo: "voice-send",
      },
      "A file from your other computer's Drive can be shared from the viewer.",
      "Working and finished tasks on the Activity board no longer show a remove button.",
    ],
  },
  {
    date: "2026-12-02",
    at: "2026-12-03T00:36:22Z",
    title: "Faster on Windows, steadier on Linux",
    summary: "Stella on Windows is ready for typing seconds sooner, and on Linux with NVIDIA graphics web pages and previews no longer close the app.",
    tags: ["Speed", "Fixes"],
    highlights: [
      "On Windows, Stella is ready for your first keystroke about four seconds sooner after starting.",
      "On Linux with NVIDIA graphics, reports, previews, maps and web pages open without closing Stella.",
      "If Stella closes unexpectedly, it reopens without the window that caused it.",
      "Views and pictures from a reply sit right under that reply.",
    ],
    more: [
      "A dictated message shows in the chat the moment you send it, with its waveform until the words arrive.",
      "Menus and popovers open with their content in place.",
      "Effort pickers show only the levels each model really runs at, and the effort you pick for Claude Code or Codex reaches the chat.",
      "After a pause of five minutes or more, Stella knows the current date and time again.",
      "A picture that couldn't be made says why and offers Try again.",
      "Dictation that fails on the provider's side or Stella's no longer costs anything, and read-aloud never charges twice for the same text.",
    ],
  },
  {
    date: "2026-12-02",
    at: "2026-12-02T19:29:29Z",
    title: "Quicker pictures, steadier sending",
    summary: "Pictures in Files open faster with less memory, and a message that can't be sent stays in the chat with Retry.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Photos and screenshots in Files and previews load at the size they're shown, so they open faster and use less memory.",
      "A message that fails to send stays in the chat marked Not sent, with Retry.",
      "Your sent message rises out of the message box the moment you send it.",
      "The message box moves to a new line before a word wraps, and the first key you press no longer makes it jump.",
    ],
    more: [
      "A large collection of saved views opens quickly.",
      "Chat on the web starts faster, and a picture you send stays in place.",
      "Dictation's waveform uses less power while you talk.",
      "Working in the activity panel no longer counts a paused task twice.",
      "Your first message in a new Stella goes out as soon as you send it.",
      "Anonymous usage counts are kept until they're safely stored, and turning them off covers counts from before.",
      { text: "First-time setup waits out a dropped connection and picks up downloads where they stopped.", product: "Launcher" },
    ],
  },
  {
    date: "2026-12-02",
    at: "2026-12-02T15:16:42Z",
    title: "Updates while you work",
    summary: "Many updates to Stella now apply while it keeps running, without closing your window.",
    tags: ["New"],
    highlights: [
      "Small updates apply in place; if one doesn't work, Stella goes straight back to the version you had.",
      "Text and files you hadn't sent yet are still in the message box after Stella restarts.",
      "Long chats with apps in them use far less power when you leave them alone, and open faster.",
      "What's new now sits in the account menu, with short demos of what changed.",
    ],
    more: [
      "Searching a task's earlier messages is much faster.",
      "Empty popovers and sections say what will show up there.",
      "Menu items and the new-reply button have names for screen readers.",
      "A task whose run failed with messages waiting no longer looks like it's running forever.",
      "Escape works right after Stella reopens your workspace.",
      { text: "Stella's log files stay under 5 MB.", product: "Launcher" },
      { text: "On Linux, Stella starts faster once it's installed.", product: "Launcher" },
    ],
  },
  {
    date: "2026-12-02",
    at: "2026-12-02T12:44:38Z",
    title: "A new look on your computer",
    summary: "Stella's desktop app has a lighter glass look, with what's running at the top and your Inbox beside the message box.",
    tags: ["New"],
    demos: [
      { id: "stella-bubble", label: "Stella's bubble at the top widens while a task runs and opens into Working and Done." },
      { id: "inbox", label: "A dot lands on the Inbox beside the message box, which opens into what needs you." },
    ],
    highlights: [
      {
        title: "What's running, at the top",
        text: "The top bar shows what's running and what's done; tap it to see each task.",
        demo: "stella-bubble",
      },
      {
        title: "Your Inbox, beside the message box",
        text: "Files, Apps and Search sit in a floating rail on the left, and your Inbox sits beside the message box.",
        demo: "inbox",
      },
      "Apps Stella builds for you can run a small helper on your computer, checked when they're saved.",
      "A new chat offers three starters, and you can connect Claude, ChatGPT or Gemini at no extra cost.",
      "Dictation starts as soon as your microphone hears you on Windows and Linux.",
    ],
    more: [
      "On Windows, Stella's character keeps moving when Windows animations are off, and Settings › Reduce motion works.",
      "On Linux and Mac, closing the window keeps Stella running, and it reopens where you left it.",
      "Files and Search no longer list Stella's own hidden folders.",
    ],
  },
  {
    date: "2026-12-01",
    at: "2026-12-02T03:33:06Z",
    title: "Sign in through your browser",
    summary: "Signing in to Stella on your computer now opens your browser, with Google, Apple or an email link.",
    tags: ["New"],
    highlights: [
      "Sign in opens stella.sh in your browser; if Stella doesn't open by itself afterwards, type the code the page shows.",
      "Watches can wake on a webhook, a new email or something happening on your computer, not only on a clock.",
      "Free chats and every plan's tasks run on Muse Ember; paid plans chat on GPT-6.1 Terra.",
      "Stella's window draws less and scrolls more smoothly, and gives memory back when you leave it alone.",
      "When your ChatGPT or Gemini plan hits its own limit, Stella says so plainly instead of offering an upgrade that wouldn't help.",
    ],
    more: [
      "Pictures you add to the message box show their thumbnails again.",
      "The Working count matches what's working, and finished topics stop spinning.",
      "Screenshot in the + menu no longer hides Stella's window.",
      "Stella stays responsive with many tasks running, and starts faster after the first time.",
      "Live voice is part of the paid plans.",
    ],
  },
  {
    date: "2026-12-01",
    at: "2026-12-01T15:31:49Z",
    title: "One Stella on every computer",
    summary: "Updates and your own changes to Stella now reach every computer you're signed in on, by themselves.",
    tags: ["New"],
    highlights: [
      "If an update won't start, Stella goes back to the version that worked, tells you, and doesn't take that update again.",
      "On Windows, Stella's window opens with its content already showing, and another Stella on the same computer no longer stops it from starting.",
      "On Linux, Stella starts and signs in on computers without the secret-tool app.",
      "A message you send before signing in goes out once you're in, and queued messages keep their order.",
      "Your skills, memories and model choice stay as they are when another computer syncs.",
    ],
    more: [
      "Pictures in views show at once when you come back to them.",
      "Your primary email account stays the one Stella uses after you reconnect it.",
      { text: "Opening Stella again during its first install waits for the install instead of failing.", product: "Launcher" },
    ],
  },
  {
    date: "2026-12-01",
    at: "2026-12-01T06:26:28Z",
    title: "Models on your own computer",
    summary: "Models you run on your computer, like Ollama or LM Studio, now show up in the model picker by themselves.",
    tags: ["New"],
    demos: [{ id: "local-models", label: "Searching the model picker finds models from Ollama on this computer, under Local." }],
    highlights: [
      {
        title: "Local models in the picker",
        text: "Pick a model you've installed locally and chat with it; if its server isn't running, Stella says so plainly.",
        demo: "local-models",
      },
      "Cloud chats and tasks start sooner, and a task that's already running keeps going while Stella updates.",
      "Views Stella makes show as a card under its reply, tables read better, and links inside a view open.",
      "Dictation keeps the last word you said before you stop or send.",
      "A message that couldn't be sent says so, with Retry.",
    ],
    more: [
      "A task that sets up a follow-up comes back with its report when the follow-up runs.",
      "On Linux Wayland, typing goes back to Stella after you use a web page, map or document inside it.",
      { text: "The app follows your iPhone's language setting, and views show as cards in the chat.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-30",
    title: "Connect your plan right when you need it",
    summary: "When a job needs Claude, ChatGPT or Gemini, Stella says so and puts the connect buttons right in the chat.",
    tags: ["New"],
    demos: [{ id: "connect-plan", label: "Stella offers ChatGPT, Claude and Gemini in the chat; one tap signs in and the request carries on." }],
    highlights: [
      {
        title: "Connect a plan in the chat",
        text: "When a job needs Claude, ChatGPT or Gemini, Stella puts the connect buttons in the chat: tap one, sign in, and the same request carries on with your plan.",
        demo: "connect-plan",
      },
      "Download Stella from a guide on stella.sh, and its first message starts on that job.",
      "Before you sign in, Stella can search the web and keep its board, and a message it couldn't send yet is still in the box after a restart.",
      "Long chats load their history much faster, and the phone reads back past 3,000 messages.",
      "A long board scrolls in the activity menu, Delete data starts fresh without errors, and Stella says plainly when its free allowance is used up.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Stella on Wayland",
    summary: "On Linux, Stella now draws straight to your Wayland desktop.",
    tags: ["New"],
    highlights: [
      "Sharper text, smooth resizing, and middle-click paste on Wayland desktops like Hyprland, GNOME and KDE.",
      "If an update can't start on your computer, Stella moves to a fixed version or goes back to the last one that worked, by itself.",
    ],
  },
  {
    date: "2026-11-30",
    title: "More of your computer on your other devices",
    summary: "A paired phone or computer now opens this computer's files, memory and model, even with no account signed in.",
    tags: ["Improvements"],
    highlights: [
      "Open the Drive files a computer's chat links to, right from your phone or another computer.",
      "Read and switch a computer's memory, and pick the model it runs, from any paired device.",
      "A message sent to a computer that's away says so, and sends when it's back.",
      "On your phone, a computer's chat shows its history and running tasks even while it's away.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Views work without an account",
    summary: "Signed out, your computer keeps your views, their data and their storage itself.",
    tags: ["Improvements"],
    highlights: [
      "Apps lists the views you made on this computer and opens them, with no account needed.",
      "Views update live and keep what you save in them, right on your computer.",
      "Another computer paired to this one shows the same views, and changes on either side show on both.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Your computer's chats on your other devices",
    summary: "A phone or computer paired to this one opens its chats the same way it opens your account's chats.",
    tags: ["Improvements"],
    highlights: [
      "Chats kept on a paired computer load their full history and stream replies live on your phone and other computers.",
      "Messages and files you send to a paired computer go out the same way as in your account's chats.",
    ],
    more: [
      "Chats kept on this computer start replying right away.",
    ],
  },
  {
    date: "2026-11-30",
    title: "A task's whole story in focus view",
    summary: "Focus view reads back to the very start of a task, and the activity board's notes read cleanly.",
    tags: ["Fixes"],
    highlights: [
      "Focus view loads a task's earlier messages all the way back to its start.",
      "Notes on the activity board read as plain text, without stray formatting marks.",
    ],
    more: [
      "Older chat history kept in the cloud loads in full again instead of stopping early.",
    ],
  },
  {
    date: "2026-11-30",
    title: "See what Stella is working on",
    summary: "The activity menu now shows a board of everything Stella and her helpers are doing, step by step, on desktop, web and phone.",
    tags: ["New"],
    highlights: [
      "Click the activity button to see each task's checklist as it moves, and open any task from its row.",
      { text: "On your phone, checklists unfold in place and a fresh task opens on its message.", product: "Mobile" },
      "One click on an image zooms in, and you can drag to look around while zoomed.",
    ],
    more: [
      "When you're reading near the end of a chat, new messages glide into view; older pages stay put when several messages arrive at once.",
      "On Windows, Stella keeps its own name and icon in Start and the taskbar instead of showing Electron's.",
      "Views Stella makes animate their drawings reliably.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Smooth dictation and live drawings again",
    summary: "The dictation waveform and animated drawings in views move smoothly again, and Stella's list of what's running stays accurate.",
    tags: ["Fixes"],
    highlights: [
      "The dictation waveform, animated drawings in views and Show Stella's ink move smoothly again, while Stella still draws nothing when the screen is still.",
      "Helpers that finished their work show as done instead of running for days.",
    ],
    more: [
      "Stella frees the memory an update's old screens used, instead of keeping it until restart.",
      "Running a second copy of Stella no longer closes the first one's browser connection when it quits.",
      "Stella reads back her own long conversations faster and more precisely.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Lighter, smoother, and richer views",
    summary: "Stella uses much less memory and CPU, scrolls smoothly, and views can now show maps, photos, sound and ask AI.",
    tags: ["New", "Polish", "Fixes"],
    highlights: [
      "Stella uses much less memory and CPU, and no longer keeps redrawing itself while nothing on screen is changing.",
      "Chats scroll smoothly: new messages and replies glide into view instead of jumping.",
      "Views can show maps, date pickers, small trend lines and reorderable lists, use your photos and files, play sounds, and ask AI for answers as they go.",
      "On a new computer, Stella starts on her own free AI right away, and connecting a plan is optional.",
    ],
    more: [
      "Stella's reply stays below a message you sent while she was still answering.",
      "On Linux, the window keeps its picture while you resize it.",
      "Your phone and the web show where each chat runs, as picked on any device.",
      { text: "Cloud chats no longer stop right as they start.", product: "Backend" },
      { text: "Agents can work faster, with higher request limits on every plan.", product: "Backend" },
      { text: "A cloud chat set to an AI that only runs on a computer says so instead of failing quietly.", product: "Backend" },
    ],
  },
  {
    date: "2026-11-30",
    title: "Chat before you sign in",
    summary: "A new Stella answers your first few messages before you sign in, and Stella's own model is now Muse Ember.",
    tags: ["New", "Fixes"],
    highlights: [
      "On a new computer, Stella answers your first few messages before you sign in or choose an AI, then asks you to sign in to keep going for free.",
      { text: "Stella's own model is now Muse Ember, for chats and tasks alike.", product: "Backend" },
    ],
    more: [
      "Pasted text's preview stays inside its card and scrolls there, with no tooltip on top of it.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Faster first start on Windows",
    summary: "A new install on Windows finishes setting up in about half a minute instead of four, and Stella starts its work faster on a Mac.",
    tags: ["Polish", "Fixes"],
    highlights: [
      { text: "On Windows, a new install finishes setting up in about half a minute instead of four or five.", product: "Launcher" },
      "On a Mac, Stella's background work gets going faster each time it starts.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Apps and Views, and a faster first start",
    summary: "Your views sort into Apps you keep and Views you read once, and a new install of Stella finishes setting up in seconds.",
    tags: ["New", "Polish", "Fixes"],
    highlights: [
      "Apps now has two tabs: Apps for the tools you keep coming back to, Views for reports and one-offs. Move any of them with Add to Apps or Remove from Apps.",
      "A new install finishes setting up in a few seconds instead of most of a minute.",
    ],
    more: [
      "Tables in chat wrap their text inside the message instead of running past it.",
      "Stella's working mark no longer goes blank or freezes while she works.",
      "The viewer's header is down to five icons, with Share right there and no Undo bar.",
      "On Linux, .m4a audio plays, and a clip that can't play says why.",
      "Tabs and the + button in the top bar no longer run into the activity label, and the open tab scrolls into view.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Undo just the last update",
    summary: "Undo on a \"Stella updated\" notification takes back only that update, and tall views show when there's more to scroll.",
    tags: ["Fixes"],
    highlights: [
      "Undo on \"Stella updated\" takes back just that update, and says so plainly when there's no earlier version to go back to.",
      "A view taller than its space fades at the edge, so a list under a drawing reads as scrollable instead of cut off.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Smoother live views",
    summary: "Animated views and drawings use far less of your computer, and a failed update leaves Stella exactly as it was.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Animated views and drawings, even ones with long lists, use a small fraction of the CPU they did.",
      "If an update can't finish, Stella puts everything back the way it was and keeps your own changes.",
    ],
    more: [
      "Screen readers name the buttons around the message box, in every language.",
      "An update started from a notification that fails explains why, the same way the Updates page does.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Faster first start, steadier sign-in",
    summary: "A new install of Stella opens in seconds, sign-in no longer fails now and then, and animated views run smoother on Linux.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "A new install opens Stella in a few seconds and finishes setting up behind the window.",
      { text: "Signing in no longer fails now and then when several requests arrive at once.", product: "Backend" },
    ],
    more: [
      "On Linux, animated views and drawings use much less CPU on fast displays, and the loading shimmer no longer freezes.",
      "A synced view that breaks while it's being edited keeps showing its last working version.",
      "A synced view switches to its file as soon as the file arrives on this computer.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Even less memory, and chats in the cloud work again",
    summary: "Stella uses about a quarter less memory in the background, and chats that run in the cloud answer again.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Chats that run in the cloud answer again; for a few hours they stopped before replying.",
      "Stella's background work uses about a quarter less memory, and Stella gives memory back when it's idle.",
    ],
    more: [
      "Stopping a cloud chat no longer cancels a newer message you sent right after.",
      "A finished task that wakes up and starts something new waits for it again instead of stopping early.",
      "When two of your computers get the same update, the second no longer waits on a merge the first gave up on.",
      "Opening many image previews at once no longer slows Stella down.",
      "Claude Code tasks no longer stall after Stella started to quit and then stayed open.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Lighter on your computer",
    summary: "Views you've scrolled past stop drawing, scrolling a chat takes about half the work, and image previews use less memory.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Views you've scrolled out of sight stop drawing, so a chat full of live views barely uses the processor.",
      "Scrolling a chat takes about half the work it did, and image previews use less memory.",
    ],
    more: [
      "Opening Stella no longer leaves a \"Couldn't load activity\" notice in the bell; ones already there clear themselves.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Smoother on Linux, lighter while tasks run, and steadier fallbacks",
    summary: "Stella on Linux no longer freezes when the desktop stalls, uses less memory while tasks run, and keeps your chat on the computer you picked.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Stella on Linux no longer freezes after the desktop stalls or while it's busy, and menus in pages inside Stella open at their normal size.",
      "Stella uses much less memory and redraws less while tasks run, especially on fast refresh-rate screens.",
      "When the computer you chose for a chat is away, another one that runs your model takes over, and the chat goes back once your computer returns.",
    ],
    more: [
      "GPT-6.2 Sol is now the default ChatGPT model and GPT-6.2 Astra the top one; earlier picks move over once.",
      "A computer standing in for another answers on its best signed-in model instead of failing for a missing sign-in.",
      "Reports from your tasks are no longer lost when you press Stop or Stella restarts.",
      "Moving a chat onto Gemini starts right away instead of waiting to shorten its history first.",
      "Views a task makes stay in Apps until Stella shows them in her reply.",
      "The dictation waveform moves again on Linux and Windows.",
      "PDFs no longer flash white while you scroll.",
      "Messages you send from your phone no longer show as aborted when Stella answers them on another computer.",
      { text: "The launcher draws its own window instead of a web page, so it uses far less memory while Stella runs.", product: "Launcher" },
    ],
  },
  {
    date: "2026-11-29",
    title: "Views for every visual, and updates that show their progress",
    summary: "Charts, trackers and other visuals Stella makes are now views you can use right in the chat, and Update shows how far along a new version is.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Every visual Stella makes, from a chart to a small tracker or tool, is now a view you can use right in the chat, on your computer and on stella.sh.",
      "While a new version gets ready, the Update button shows how far along it is.",
      "Stopping a task always sticks now, even when a message or a move to another computer is on its way at the same moment.",
    ],
    more: [
      "Cloud apps are retired: Stella no longer makes them, and ones made before no longer open. Ask for an app and Stella builds it as a view.",
      "If an update leaves Stella broken, Undo now also puts back the packages the older version needs.",
      { text: "The launcher checks for a newer version of itself every few hours and moves onto it the next time Stella starts.", product: "Launcher" },
      "On Windows, websites inside Stella keep you signed in after Stella's engine updates.",
      "Stella quits in under a second on Mac and Linux.",
      "On Windows, computer use and screen readers see what's in Stella's window right away.",
      "A table with a label column no longer breaks the view it's in.",
      "Sending from stella.sh no longer ends in \"Not sent\" when the chosen model only runs on a computer.",
      "A task that has finished no longer shows as Waiting after it checks in again later.",
    ],
  },
  {
    date: "2026-11-28",
    title: "A faster, lighter Stella, and Views you can use",
    summary: "Stella on your computer moves to a new engine that opens faster and uses less memory, and Stella can now build small interactive views right in your chat.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Stella on your computer runs on a new, lighter engine: it opens faster, scrolls smoothly and uses less memory. Your chats, settings and sign-in carry over as they are; the first start after the update fetches the new engine once.",
      "Stella can build small interactive views in the chat, like a tracker, a checklist or a dashboard, and they work on stella.sh too.",
      "On the Free plan, reaching the limit offers a one-click switch to your ChatGPT, Claude or Gemini plan, with Stella Plus beside it.",
    ],
    more: [
      "Settings › Claude and ChatGPT is now AI plans, and Google's models are called Gemini everywhere.",
      "A command that runs away inside a task can no longer slow down or stop Stella itself.",
      "On Windows, opening Stella again brings its window back when it was closed to the tray.",
      "The web chat on stella.sh opens straight into your chat, without a sign-in flash.",
    ],
  },
  {
    date: "2026-11-27",
    title: "A much bigger Drive, and a guide to meet Stella",
    summary: "Drive holds up to 2 TB with no file limit, a full Drive no longer stops you sending a photo, and Stella's first message comes with a Meet Stella guide.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Drive storage grows to 100 GB on Plus, 500 GB on Pro and 2 TB on Max (Free gets 2 GB), and there's no longer a limit on how many files it holds.",
      "When your Drive is full, images you send in a chat still reach Stella: they're sent without being saved to the Drive.",
      "Setup is two short steps again, choosing your AI and then extras, and Stella's first message is a short hello with a Meet Stella guide that opens on any device, even signed out.",
    ],
    more: [
      "An empty chat is just the chat, with the message box at the bottom, instead of a separate start screen.",
      "Signed out, the chat no longer has a floating sign-in banner over it; Sign in stays at the top right.",
      "Searching a long task's history is many times faster, and Stella's own database on your computer frees unused space so it stays small.",
      { text: "The phone opens the same Meet Stella guide from Stella's first message.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-26",
    title: "Helpers no longer get stuck waiting",
    summary: "When a helper asks the task that started it a question, that task now hears it and answers, wherever each of them runs.",
    tags: ["Polish", "Fixes"],
    highlights: [
      "A helper that asks its task for an answer and pauses no longer waits forever: the task is reminded and replies, whether they run on the same computer, on different computers or in the cloud.",
      "A finished helper that gets a note from a teammate no longer shows up as having ended without reporting.",
    ],
    more: [
      "Buttons in Settings are quieter and more consistent, with red kept only for things that really delete.",
      { text: "When you come back to a chat on your phone after a while, it opens on your newest messages in the right order, instead of showing older ones below the latest reply or an empty screen.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-25",
    title: "Chats carry on from your other computers",
    summary: "When the computer a chat runs on is away, Stella carries on from another of your computers before turning to the cloud.",
    tags: ["Polish"],
    highlights: [
      "If the computer a chat runs on is asleep or offline, another of your computers that is on picks the chat up, and the cloud steps in only when none can.",
      "This works for messages you send from your phone or the web too, and when you write from a computer, that computer can answer itself.",
      "If Gemini isn't signed in on the computer that picks a chat up, Stella answers there with Claude Code when it can.",
    ],
    more: [
      "When a long conversation needs fresh notes, Stella now writes them in the background and keeps going, and anything you send in the meantime stays in order after them.",
    ],
  },
  {
    date: "2026-11-25",
    title: "A lighter Settings and instant Plans & Usage",
    summary: "Settings has a cleaner, roomier look, Plans & Usage opens instantly, and files you open again appear right away.",
    tags: ["Polish"],
    highlights: [
      "Settings has a lighter, roomier look that matches Account on your phone, with fewer boxes and less repeated text.",
      "Plans & Usage opens instantly and stays the same size while it loads, with a short summary of your usage at the top.",
      "Pages, PDFs and files you opened recently come back right away when you open them again, and a PDF shows its first page almost at once.",
    ],
    more: [
      "A video or sound playing in a page you close stops instead of carrying on in the background.",
    ],
  },
  {
    date: "2026-11-25",
    title: "Long conversations and tasks stay on track",
    summary: "Stella now keeps the details that matter when a long conversation or task carries on, so it picks up right where it left off.",
    tags: ["Polish"],
    highlights: [
      "When a conversation or task gets long, Stella writes itself clear notes before it carries on: what you asked for, what’s done, what didn’t work, and exactly what comes next.",
      "Your instructions stay in your own words, along with the names, numbers and files the rest of the work needs, so nothing important gets lost partway through.",
      "It works the same with every AI you use, on your computer and in the cloud.",
    ],
    more: [
      "Anything still running, like a task Stella handed off or a long command, carries over too, and Stella can still look back through the whole conversation when it needs to.",
    ],
  },
  {
    date: "2026-11-25",
    title: "The bell remembers your notifications",
    summary: "The bell now keeps your past notifications, so you can look back at anything you missed.",
    tags: ["New"],
    highlights: [
      "Notifications stay in the bell after you read them or act on them, and they’re still there after Stella restarts.",
      "Opening the bell marks what’s new since you last looked. Everything older is listed under Earlier, with its time or date.",
      "You can still open What’s new, Email, Plans or Models from an older notification.",
    ],
    more: [
      "Hover over a notification to remove just that one. Clear all asks once more before it empties the list.",
      "The bell keeps your last 200 notifications. Anyone who signs in with another account sees only their own.",
    ],
  },
  {
    date: "2026-11-25",
    title: "Stella keeps itself up to date",
    summary: "Stella now installs new versions by itself, and tells you what changed.",
    tags: ["New"],
    highlights: [
      "Stella installs new versions on its own. Small ones go in after a short pause. Ones that restart Stella wait until you switch to another app or minimize it. Neither interrupts a reply or a recording.",
      "If a new version clashes with changes you made to your own Stella, Stella merges the two by itself, checks the result still starts, and then installs it.",
      "After an update, the bell tells you what changed. Click More to see every release, newest first.",
    ],
    more: [
      "Turn Automatic updates off or on from the arrow next to the Update button, or in the Updates tab. The Update button still installs a version right away.",
      "If a new version can’t be installed or merged, Stella stays on the one you have, tries only once, and leaves the Update button for you.",
      "After a restart in the background, Stella reopens behind the app you’re using instead of jumping in front of it.",
      "Stella’s built-in instructions and skills are shorter and clearer, leaving more room in each conversation for your work.",
    ],
  },
  {
    date: "2026-11-25",
    title: "A viewer you can resize and pull out",
    summary: "Files, pages and apps open in one viewer you can resize or pull out into its own window.",
    tags: ["New", "Polish"],
    highlights: [
      "Files, pages and apps all open in one viewer. Drag its edge to make it wider, or pull it out into a window of its own.",
      "Reports Stella writes as web pages show a preview card under the reply, on your computer and on your phone.",
      "Saved logins are simpler to approve: Allow on any of your trusted devices answers for all of them, and Ask again responds right away.",
    ],
    more: [
      "Chat keeps the order things happened in, even when a computer’s clock is wrong or jumps after sleep.",
      "The Email page is available in all 28 languages.",
      { text: "“Scroll to latest” no longer gets stuck in a short chat.", product: "Mobile" },
      { text: "Switching tabs in the bottom bar is instant, and the Files grid scrolls smoothly.", product: "Mobile" },
      { text: "The Account drawer has a lighter, roomier look.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-24",
    from: "2026-11-23",
    title: "Talk over Stella, and saved logins on every device",
    summary: "Send a message while Stella is working and she switches to it. Saved logins now sync between your devices.",
    tags: ["New", "Polish"],
    highlights: [
      "Send a message while Stella is working and she switches to it, instead of finishing the old reply first. The Stop button is gone from the composer; a quiet Stop appears next to the working indicator if a reply runs long.",
      "Saved logins sync between your computers and your phone, and tasks running in the cloud can use them too. A new device joins with a code shown on both screens.",
      "The Email page has a new look on your computer, on the web and on your phone.",
    ],
    more: [
      "Gemini signs in and installs just like Claude Code.",
      "The model picker follows where the chat runs, so it only shows models that place can use.",
      "Stella opens faster and uses less power while it sits idle.",
      "You never have to sign in to use Stella on your computer.",
      "Your computer no longer shows a system notification every time a task finishes.",
      "Signing out of every device ends every session at once.",
      "Dictation keeps your first words.",
      "A reply keeps going on your computer when the internet connection drops for a moment.",
      "When Stella uses a website for you, she types and clicks at a natural pace, and passwords never appear in what her tasks read.",
      { text: "A new bottom bar with an icon for each page, and Account opens as a drawer from the left.", product: "Mobile" },
      { text: "You can send a new message while the last one is still being worked on.", product: "Mobile" },
      { text: "Tables, code and media in a message scroll sideways again, and the last line of a message is no longer cut off.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-22",
    title: "A two-step setup and a lighter install",
    summary: "Setting up Stella takes two steps, and installs are up to 1.3 GB smaller.",
    tags: ["New", "Polish"],
    highlights: [
      "Setting up Stella takes two steps: choose your AI, then turn on any extras you want, like Gmail, the Chrome extension, and the Mac permissions for seeing and using your screen. Then you’re in the chat.",
      "Stella takes up less room on your computer: installs are roughly half a gigabyte to 1.3 GB smaller. The tools Stella uses to change its own code arrive the first time you ask for a change.",
      "Changing Stella on Windows is much faster. After the first change, the next ones start almost at once instead of reinstalling every time.",
    ],
    more: [
      "New installs follow your system’s light or dark mode.",
      "“How did you find Stella?” and the suggestion to get the phone app now show once, after you’ve used Stella for a while, instead of during setup.",
      "A Claude Code task in the cloud that leaves a long command running now reports back when the command finishes.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Gemini on your Google plan, and a faster start",
    summary: "Use Gemini on your own Google plan, and Stella’s window opens up to twice as fast.",
    tags: ["New", "Polish"],
    highlights: [
      "Sign in with Google in Settings, next to Claude and ChatGPT, to use Gemini on your own Google plan. Its models appear in the model picker on your computer and your phone, and run on the computer you signed in on.",
      "Stella’s window opens up to twice as fast, and new installs download less.",
      "Scrolling on Windows is smooth, keeping up with high-refresh screens instead of dropping frames.",
    ],
    more: [
      "After you sign in to a service, your browser shows a Stella page that says plainly whether it worked.",
      "A computer whose clock is wrong can still use Stella’s models.",
      "Fresh installs on some Windows PCs that stopped at launch start again.",
      "The composer has a clean bottom edge, with no dark shadow and nothing cut off.",
      "Claude Code conversations sync between your devices with fewer, smaller uploads.",
    ],
  },
  {
    date: "2026-11-20",
    from: "2026-11-18",
    title: "Email moves into Stella",
    tags: ["New", "Fixes"],
    highlights: [
      "Stella reads your Gmail at set times (three times a day on paid plans, once a day on Free) and keeps one Email page on desktop, web, and phone: what needs you, with her suggestion and a drafted reply, what she handled, with undo, and what’s waiting on someone else.",
      "Replies stay drafts until you say yes. Tell Stella an email doesn’t matter and she leaves mail like it alone; anything she marks urgent reaches your phone.",
      "Canvases can talk back: buttons and forms in a canvas Stella made send your choice straight to the chat.",
    ],
    more: [
      "Drafts Stella replaced, sent, or dropped leave your Gmail Drafts folder.",
      "Check now picks up new mail even before Gmail has passed it on.",
      "The Email page shows when each item’s newest email arrived.",
      "Background tasks are steadier: a report is never lost when another reply arrives, a task you stopped stays stopped, and each report covers every answer since the last one.",
      "Stella no longer flashes console windows on Windows.",
      { text: "Long pastes send as “Pasted text” instead of failing.", product: "Mobile" },
      { text: "Typing in the Email page’s Tell Stella box no longer zooms the page on iPhone.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-17",
    from: "2026-11-16",
    title: "A new reading voice and self-repairing Claude Code",
    tags: ["New", "Fixes"],
    highlights: [
      "Read aloud has a new, more natural voice.",
      "Send feedback from the app straight to the Stella team, even when you’re not signed in. The dialog says exactly what it sends.",
      "Claude Code repairs itself: Stella only starts a copy that works, falls back to the last one that did, and fixes a broken install.",
    ],
    more: [
      "Scheduled tasks are more dependable: a run that fails is retried or reported, never quietly counted as done, and each run reaches the right computer.",
      "When a task fails, it shows the real reason, whichever AI it runs on.",
      "Links inside a canvas open the same way chat links do, on desktop, web, and phone.",
      "Copy and Share work reliably, including for files in Stella Drive.",
      "Files open faster in the viewer, its thumbnail strip stays put when you click it, and a reply’s Drive files show real thumbnails right away.",
      "When a model runs into a problem, the message opens the model picker instead of pointing to a Settings page that doesn’t exist.",
      "On Linux, Stella starts even when the system sets a zero real-time CPU limit.",
    ],
  },
  {
    date: "2026-11-15",
    from: "2026-11-13",
    title: "Linux computer use and clearer task status",
    tags: ["New", "Fixes"],
    highlights: [
      "Stella can use apps on Linux (Hyprland) in the background. On Windows, it now stays in the background unless you ask it to take over.",
      "Tasks that are waiting show a clock and “Waiting”, tasks on hold sit in their own quiet Paused group, and a task stuck on one step is flagged as possibly stuck.",
      "Settings has a new Claude and ChatGPT tab for your AI sign-ins, and a shorter Account tab where you can see your signed-in devices, delete your data, or delete your account.",
    ],
    more: [
      "Claude Code tasks cut off by an update, restart, or crash continue where they left off.",
      "If work on a computer is waiting for a Claude sign-in, your phone tells you, and the task says so instead of looking busy.",
      "Stella stays quiet when a background check has nothing to say, instead of posting an empty message.",
      "Stopping a task also stops every helper under it and the programs they started.",
      "A file you replace in Stella Drive shows as changed everywhere it’s linked.",
      "Memory syncs files of any ordinary size, and the bell tells you when one is too big.",
      "Schedule notices that arrive together share one card, and deleting a schedule asks once, in place.",
      "Browser tasks wait for pages to settle before they click or read, and computer use on Mac is quicker.",
      "“Show in composer” for the model picker stays on after a restart.",
      { text: "Dictation keeps every word when you switch apps mid-recording, and keeps recording in the background on iPhone.", product: "Mobile" },
      { text: "Send securely stays in view while you type into a secure card.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-12",
    from: "2026-11-11",
    title: "Email, a notification bell, and one Update for every computer",
    tags: ["New", "Polish"],
    highlights: [
      "Email arrives: turn it on and Stella sorts your new Gmail, keeps a list of what needs you, and prepares replies. (It became the Email page a week later.)",
      "Notifications live in a bell in the top bar instead of piling up above the composer.",
      "Changes you’ve asked Stella to make to itself reach all your computers with one Update. They’re merged before they’re offered, and you choose which computers get them.",
    ],
    more: [
      "Tell Stella a rule once and every task follows it.",
      "When a task has a question, Stella answers it herself when she can and only asks you what she can’t settle.",
      "Tasks pause when you quit and continue by themselves when Stella starts again. Stella can also move a task from an offline computer to the cloud or another computer.",
      "If your Claude Code sign-in ends, the reply waits for you to sign back in instead of failing.",
      "A message you send before Stella is ready is kept and goes out by itself.",
      "Stella asks once whether your other devices may start tasks on this computer. Change it later in Settings › Privacy.",
      "Browser tabs Stella opened for a task close a few minutes after it ends and come back if it resumes; tabs you took over stay open.",
      "Install Claude Code in one click wherever Stella says it’s missing.",
      "A tidier top bar: icons first, then Models beside Account.",
      "On Windows, Stella has its own window icon and can apply changes to itself without admin rights.",
      "Your own OpenRouter key can power Email.",
    ],
  },
  {
    date: "2026-11-10",
    from: "2026-11-09",
    title: "Record your screen, and new models right away",
    tags: ["New", "Polish"],
    highlights: [
      "Record screen: press ⌥⇧S (Alt+Shift+S) or pick it from the + menu, then talk and draw on your screen to show Stella what you mean. It works from any app, on Mac and Windows.",
      "New models from your providers show up in the model picker as soon as they’re released, without waiting for a Stella update.",
      "Stella’s app icon shows an unread badge, and a soft sound plays when Stella messages you.",
    ],
    more: [
      "Right-click menus throughout the app.",
      "If a model blocks a reply for safety reasons, a card lets you remove those messages or carry on with another model.",
      "Changes to Stella’s look apply in place, and undo themselves if they break something.",
      "A reload or restart keeps your window where it was, along with your open files and your unsent drafts and attachments.",
      "Claude Code stays up to date without a terminal, and setup can install it for you in one click.",
      "Macs without a dictation service transcribe on the device.",
      "When your free trial of Stella’s models runs out, Stella offers to connect your ChatGPT or Claude plan first.",
      "Drag top-bar tabs to reorder them; they stay usable in narrow windows.",
      "Stella says “tasks” instead of “agents” everywhere.",
      { text: "Wide tables, code, and media scroll sideways, and you can select text inside a message.", product: "Mobile" },
      { text: "The composer’s mic button is easier to tap.", product: "Mobile" },
    ],
  },
  {
    date: "2026-11-08",
    from: "2026-11-03",
    title: "A floating file viewer and tabs in the top bar",
    tags: ["New", "Polish"],
    highlights: [
      "The right sidebar is gone. Files open in a floating viewer you can move and resize, and the browser, apps, and canvases open as tabs in the top bar (⌘T for a new one, ⌘1–9 to switch).",
      "Connect more than one Google account, and connect Google through Stella’s own sign-in.",
      "If your session ends, your chat stays on screen and new messages wait until you sign back in, instead of signing you out.",
    ],
    more: [
      "The top bar’s + opens a quick menu with search and everything you can open.",
      "The viewer puts your media first, with its actions in the top bar and one thumbnail strip for every kind of file.",
      "Attach files of any size.",
      "Long chats with many images keep working; images are resized as they come in.",
      "Claude Code and ChatGPT plans search the web with their own tools.",
      "“Hey Stella” works again after a voice conversation ends, and follows your system microphone.",
      "Attachments keep their original names, and dropped images keep their thumbnails after sending.",
      "Stella no longer posts a partial answer and then repeats it.",
      "Web chat shows when Stella is working, and Stop stops the reply.",
      "Saved private values have their own page in Settings.",
      "Stopping dictation while the mic is still opening works, and a crash no longer leaves your Mac muted.",
      "On Windows, the window no longer opens blank, and the pet takes clicks and drags again.",
      { text: "Attachments send right away, and the composer follows a model you pick on another device.", product: "Mobile" },
    ],
  },
  {
    date: "2026-10-23",
    from: "2026-10-16",
    title: "Use Stella without an account",
    tags: ["New", "Fixes"],
    highlights: [
      "Use the desktop app without an account, with Claude Code, ChatGPT, your own API keys, or local models. Your chats stay on your computer until you sign in and choose to add them to your account.",
      "Setup picks Claude Code for you when it’s already installed and signed in.",
      "On the Free plan, scheduled tasks run on your computer, and wait for it if it’s off or asleep.",
    ],
    more: [
      "Long answers from Stella’s models are no longer cut short, and long thinking doesn’t time out.",
      "Images are prepared as soon as you attach them, so sending is quicker.",
      "Video generation uses a newer model that always includes sound.",
      "Web pages in Stella Drive open and play with the files beside them.",
      "Secure cards ask for a whole login or card at once, with the right keyboard and autofill.",
      "Shared video links play on iPhone.",
      "Files Stella downloads in its browser are there for her tasks to use.",
      { text: "Dictation keeps recording when you switch apps.", product: "Mobile" },
    ],
  },
  {
    date: "2026-10-15",
    title: "New plans and clearer task updates",
    tags: ["New", "Billing"],
    highlights: [
      "New Free, Plus, Pro, and Max plans: start free, then choose more usage as you need it.",
      "See your usage as percentages, compare plans, and upgrade from the plan picker.",
      "On desktop, scheduled tasks leave a card in chat when you create or change them. Click the card to open Schedule with that task highlighted.",
    ],
    more: [
      "When Claude Code reaches a usage limit, a chat card shows what paused and offers a Resume button.",
      "Sending a message and following a long reply scroll more smoothly on desktop.",
      "Saved servers are easier to find in Settings → Account → Server.",
    ],
  },
  {
    date: "2026-10-14",
    title: "Sign-in and everyday reliability",
    tags: ["New", "Fixes"],
    highlights: [
      "Sign in with Google, or use an email link, to bring your account across devices.",
      "Request account deletion from Settings → Account → Delete account.",
      "Finished background tasks bring their results back more reliably, including when work runs on another computer.",
    ],
    more: [
      "Stella now asks you to sign in before you start chatting.",
      "Desktop dictation gets ready sooner so the first word is less likely to be missed.",
      "Desktop updates arrive without a manual check, and a failed update is caught before replacing the working app.",
      { text: "Find files with search and type filters.", product: "Mobile" },
    ],
  },
  {
    date: "2026-10-13",
    from: "2026-10-12",
    title: "More control over your account and files",
    tags: ["New", "Fixes"],
    highlights: [
      "Connect Claude Code accounts from Settings, see where they are in use, and sign in on another computer from the same place.",
      "Custom MCP connections now belong to your account and work when Stella runs in the cloud.",
      "Add a passkey, manage signed-in sessions, and receive an alert when a new device signs in.",
      "Linked files open from the computer or Drive where they live, with previews for plain-text and log files.",
    ],
    more: [
      "Export your data from Settings and choose whether to share optional diagnostics.",
      "Reminders offer Done and Snooze, and schedules handle time zones more reliably.",
      "Images linked from Markdown files appear in file previews.",
      "Scheduled check-ins and watch results appear once instead of repeating.",
      "Long conversations and task reports are easier to scroll through without losing your place.",
      "Claude Code conversations keep more of their context when work moves between the cloud and a computer.",
    ],
  },
  {
    date: "2026-10-11",
    from: "2026-10-10",
    title: "Your files across devices",
    tags: ["New", "Fixes"],
    highlights: [
      "Stella Drive links open across your devices, with images, audio, and video available in the file viewer.",
      "Canvas links are private by default. Use Share when you want to make a file public.",
      "Connect your own AI provider keys to your account and use them for work in the cloud.",
    ],
    more: [
      "Stella Browser remembers website sign-ins between sessions.",
      "Claude Code sessions recover more reliably after interrupted work.",
      "Scheduled tasks keep their setup instructions out of chat and show Stella’s answer instead.",
      { text: "Files, Schedule, and Apps have clearer navigation and more consistent empty states.", product: "Mobile" },
    ],
  },
  {
    date: "2026-10-08",
    title: "Richer replies on your phone",
    tags: ["New", "Polish"],
    highlights: [
      { text: "Replies bring images and other attachments together in a preview strip, with file links underneath.", product: "Mobile" },
      { text: "Answer Stella’s questions and secure-input requests from your phone, even when the work is happening elsewhere.", product: "Mobile" },
      { text: "Interactive canvases open with their own titles and can load the images, fonts, and libraries they need.", product: "Mobile" },
    ],
    more: [
      { text: "Task activity shows clearer status icons and no longer brings finished tasks back as running.", product: "Mobile" },
      { text: "Clearer voice-call errors and more reliable push-notification registration after changing accounts.", product: "Mobile" },
    ],
  },
  {
    date: "2026-10-05",
    title: "Make Stella your own",
    tags: ["New", "Polish"],
    highlights: [
      "Ask Stella to change the desktop app, then apply or undo the changes. Bring a change to another computer when you want it there too.",
      "Connect multiple Claude Code and ChatGPT accounts and switch between them.",
      "A rebuilt first-run walkthrough makes it easier to set up Stella and choose how you want to work.",
    ],
  },
  {
    date: "2026-09-27",
    from: "2026-09-26",
    title: "v0.1.104 – v0.1.105",
    tags: ["New", "Polish"],
    highlights: [
      "See background tasks in the chat top bar and adjust your conversation from Chat settings.",
      "The composer’s plus button opens a dedicated attachment sheet.",
      "Stella starts faster, and typing no longer makes the rest of the window work as hard.",
    ],
    more: [
      "Queued messages look like sent messages, making the conversation easier to follow.",
      "Dictation starts listening while the connection gets ready.",
      "Model choices stay in sync with your account.",
    ],
  },
  {
    date: "2026-09-12",
    title: "v0.1.103",
    tags: ["Polish"],
    highlights: [
      { text: "Workspace apps open edge to edge, with one back control to return to Stella.", product: "Mobile" },
    ],
    more: [
      { text: "The app library loads faster and keeps recently opened apps ready.", product: "Mobile" },
      "Install Stella on Linux with a single command.",
      "Improved keyboard access in dialogs and filled in missing translations.",
    ],
  },
  {
    date: "2026-09-11",
    title: "v0.1.102",
    tags: ["New"],
    highlights: [
      "Apps Stella builds in the cloud are available across desktop, browser, and phone.",
    ],
  },
  {
    date: "2026-09-10",
    title: "v0.1.101",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Files and connected-app actions appear as compact pills above Stella's replies, with fewer duplicate links and cards.",
      "Open files from Stella Drive directly in the workspace panel.",
      "Reply navigation and focused conversations are easier to follow across desktop and mobile.",
    ],
    more: [
      "New chats enter your history after you send the first message, keeping unused empty chats out of the list.",
      { text: "Scrolling stays steadier when you drag through a conversation while a reply arrives.", product: "Mobile" },
      { text: "Read-aloud starts and recovers from interrupted playback more reliably.", product: "Mobile" },
      { text: "Settings stays accessible while your computer connects, and activity lists show fewer duplicate file entries.", product: "Mobile" },
    ],
  },
  {
    date: "2026-09-08",
    from: "2026-09-07",
    title: "v0.1.94 – v0.1.100",
    tags: ["New", "Fixes"],
    highlights: [
      "Replies to earlier messages now include a quote you can follow back to the original ask. Open a focused conversation to read the exchange together.",
      "When a background task finishes, its reply brings the task reference and produced files together.",
      "Create a new chat from Conversation history. Empty chats show Home automatically.",
    ],
    more: [
      "Brief connection interruptions no longer immediately show an offline notice.",
      "ChatGPT connections recover expired sessions more reliably and show a reconnect notice when sign-in is needed.",
      "Background tasks with similar descriptions keep their own identities and results.",
      { text: "Conversation text stays visible while messages sync, and replies from your paired computer arrive in the right order.", product: "Mobile" },
      { text: "Realtime voice starts more reliably and has updated character animations for each stage of the conversation.", product: "Mobile" },
      { text: "Refined the composer, theme controls, and file links in completed task replies.", product: "Mobile" },
    ],
  },
  {
    date: "2026-09-07",
    from: "2026-09-05",
    title: "v0.1.86 – v0.1.93",
    tags: ["New", "Polish"],
    highlights: [
      "Use Stella across desktop, browser, and phone, with conversation history available across clients.",
      "Background agents can work through hosted services as well as your computer, then bring their results back into your conversation.",
      "Dictation shows listening feedback as you speak and handles interrupted recordings more reliably.",
    ],
    more: [
      "Stella responds with working feedback sooner, and the indicator settles when the response is complete even if background tasks are still running.",
      "File attachments keep the references agents need to read them, while internal attachment details stay out of your visible message.",
      "Browser chat supports attachments and remembers your model choices.",
      "Improved recovery for interrupted agent work and access to completed task reports.",
      "Large conversation histories load in smaller portions to keep navigation responsive.",
      { text: "Create chats, switch conversations, and choose a model without connecting to a computer.", product: "Mobile" },
      { text: "Photos and files remain available in conversation history, and previews recover after your computer reconnects.", product: "Mobile" },
      { text: "Updated menus, settings sheets, text selection, and screen spacing, with fixes for Android touch controls and guest sessions.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-29",
    from: "2026-08-28",
    title: "v0.1.82 – v0.1.85",
    tags: ["New", "Polish"],
    highlights: [
      "Desktop updates download in the background so they're ready for a one-click install.",
      "Stella can run apps made of multiple processes, including projects with a separate frontend and server.",
      "Connect a Link wallet from Stella and manage the connection in Settings.",
    ],
    more: [
      "Working feedback now sits in a chat bubble with a cleaner transition into Stella's reply.",
      "Model controls are available without enabling Developer mode.",
      "Rewinding a conversation also clears leftover reply overlays.",
      "Links in chat open in Stella's browser.",
      "Improved Claude Code startup and delivery of follow-up instructions while an agent is working.",
      { text: "Long chats load in portions and keep your reading position more reliably.", product: "Mobile" },
      { text: "Animations pause while the app is in the background, and the onboarding character has a new face.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-27",
    from: "2026-08-24",
    title: "v0.1.72 – v0.1.81",
    tags: ["Polish", "Fixes"],
    highlights: [
      "Long conversations use less work to load and update, and large CSV previews are capped to keep the interface responsive.",
      "Scheduling tools now handle recurring check-ins and edits alongside other scheduled work.",
      "Windows releases are signed and verified, with fixes for dragging the desktop window.",
    ],
    more: [
      "Working messages better follow the task Stella is performing.",
      "Improved sign-in handoffs and session handling across the app.",
      "The phone connection screen includes an Android download QR code.",
      "Improved command-output handling so large or repeated output does not overwhelm a task.",
      { text: "Selected assistant text keeps its formatting, and active agents take priority in the activity list.", product: "Mobile" },
      { text: "Updated dictation and improved generated-image model selection.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-22",
    from: "2026-08-20",
    title: "v0.1.62 – v0.1.71",
    tags: ["New", "Polish"],
    highlights: [
      "Agent activity is easier to scan, with simpler status rows and file pills for completed work.",
      "Long chats load older messages as you need them, while long user messages collapse to a short preview.",
      "Rewind now removes the later conversation from the timeline and shows a visible confirmation.",
    ],
    more: [
      "Improved recall of earlier conversations and custom OpenRouter model selection.",
      "Stella can check on a background agent without interrupting its work.",
      "Scheduled scripts can use your signed-in session more reliably.",
      "Updated text-selection contrast and Linux onboarding layout.",
      { text: "An activity hub brings agents and schedules together, with schedule changes appearing as they happen.", product: "Mobile" },
      { text: "Fixed chat-sync and voice freezes, post-send scrolling jumps, and replies redrawing when they finish.", product: "Mobile" },
      { text: "Starting dictation stops read-aloud immediately.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-19",
    from: "2026-08-17",
    title: "v0.1.50 – v0.1.61",
    tags: ["New", "Fixes"],
    highlights: [
      "Read-aloud begins playing before the full audio is ready, on desktop and mobile.",
      "Each conversation remembers its model choice, and opening a chat from history restores its setup.",
      "Windows updates use a Stella progress screen and handle the browser connection more reliably during restart.",
    ],
    more: [
      "Long tasks better preserve your latest instruction when older context is condensed.",
      "Cleaner working indicators hide raw command payloads and avoid blank space left by replaced replies.",
      "Sidebar tabs recover when their underlying item is removed, and tab labels stay visible.",
      "Browser extension setup has clearer connection states.",
      { text: "Generated images are easier to share, with fixes for duplicate results and canceled jobs.", product: "Mobile" },
      { text: "Read-aloud recovers from playback stalls, and dictation finishes without competing audio sessions.", product: "Mobile" },
      { text: "Restored richer tool activity and separate cards for agent tasks.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-17",
    from: "2026-08-15",
    title: "v0.1.43 – v0.1.49",
    tags: ["New", "Fixes"],
    highlights: [
      "Linux packaging now supports Arch and Omarchy.",
      "The workspace panel has separate tabs for files, browser pages, and quick chats, with titles based on what you open.",
      "Stella's browser keeps signed-in website sessions in sync more reliably.",
    ],
    more: [
      "Switching models during a long conversation handles context limits more reliably.",
      "Sending a message no longer clips its top or leaves it stranded halfway down the chat.",
      "Agent rows open their transcripts, with a separate control for task details.",
      "The phone connection dialog opens directly to pairing.",
      { text: "Background task results appear as they finish, and activity cards stay in place while updates arrive.", product: "Mobile" },
      { text: "Improved message ordering and recovery when conversation sync falls behind.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-14",
    title: "v0.1.37 – v0.1.42",
    tags: ["New", "Polish"],
    highlights: [
      "Stella now runs on Linux, with a native AppImage build that installs cleanly and opens Stella links just like it does on macOS and Windows.",
      "Every chat tab remembers its own model, engine, and reasoning setting, so switching between conversations keeps the setup you picked for each one.",
      "Helper-agent threads are far calmer to read — tool calls and reasoning collapse into tidy, clickable rows you can expand only when you want the detail.",
    ],
    more: [
      "The Fast toggle is back in the composer's compact model picker, so you can drop a model like ChatGPT into a quicker, lighter mode without opening the full picker.",
      "Windows updates now show clear installer progress and relaunch cleanly, and the restart icon no longer spins forever.",
      "Fixed a monitor-level flicker some Windows setups saw by disabling an overlay path that misbehaved.",
      "Chat scrolling is steadier — tabs open at the true bottom, and Stella is less likely to jump or interrupt while you read.",
      "Copy now grabs the image or file on attachment-only messages, not just the text.",
      "Voice and connector transcripts are saved alongside your conversation, so they're still there when you come back.",
      { text: "The message menu feels more native — a larger glass menu, cleaner quote chips, a roomier scrollable “+” menu, and text selection that exits when you tap away or scroll.", product: "Mobile" },
      { text: "Tapping a Stella file link opens the file, and artifact cards from orchestrated work show up again.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-12",
    title: "v0.1.33 – v0.1.36",
    tags: ["New", "Polish"],
    highlights: [
      "Fork a conversation from any of your messages, or rewind safely to an earlier point and take the chat in a different direction.",
      "Helper agents are grouped beneath the work that started them, making busy projects much easier to follow from Home and Activity.",
      "Browser control is more capable and resilient, including better extension handoff, network handling, and screenshots from sites such as ChatGPT.",
    ],
    more: [
      "Drag files into the chat even while Stella is working or streaming a reply.",
      "Account and Settings now share one signed-in menu, with a New chat shortcut in History.",
      "Working labels are shorter and clearer — Starting, Updating, and Pausing work — without exposing internal agent jargon.",
      "Microphone and screen-capture permissions refresh more accurately, and Settings stays a consistent size as you move between sections.",
      "Windows computer control and shell commands recover more reliably across pipe, framing, and command-syntax differences.",
      { text: "Messages gained a native-feeling press menu for selecting text, sharing, quoting, and rewinding, alongside a faster sidebar and smoother streaming text.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-11",
    title: "v0.1.29 – v0.1.32",
    tags: ["New", "Polish"],
    highlights: [
      "Sign in inside Stella's browser more naturally, including popup flows, security-key prompts, and sites that check the browser they are running in.",
      "Save your own prompt presets next to Stella's built-in system prompt, then reuse them whenever you start a chat.",
      "Steer an active orchestrated task immediately instead of waiting for the current step to finish.",
    ],
    more: [
      "Desktop updates are discovered sooner and relaunch more reliably after installation.",
      "Direct-mode replies hand off more cleanly, avoiding stale intermediate text when a newer answer is ready.",
      "Browser sessions recover from stalled bridges while keeping each task scoped to the right tabs.",
      "Windows computer control is steadier when helper processes disconnect or restart.",
      { text: "Desktop chat reconciliation and rapid steering are more dependable from your phone, and realtime voice routes correctly to the iPhone loudspeaker.", product: "Mobile" },
      { text: "Answer synthesis gained stronger provider routing and automatic fallbacks when the preferred provider is unavailable.", product: "Backend" },
    ],
  },
  {
    date: "2026-08-11",
    from: "2026-08-10",
    title: "v0.1.25 – v0.1.28",
    tags: ["New", "Polish"],
    highlights: [
      "New chats now start in Orchestrator mode, so Stella can coordinate longer work and helper agents by default.",
      "The Stella mark is now drawn as a crisp vector, and its star becomes the live working indicator while Stella is busy.",
      "Phone pairings survive desktop identity repairs, so reconnecting the same computer no longer means starting over.",
    ],
    more: [
      "macOS update restarts complete more reliably, while Windows updates install quietly and finish with a cleaner relaunch.",
      "External agent engines start from a safe local directory in packaged builds.",
      "Voice sessions refresh provider credentials more reliably, including xAI sign-in tokens.",
      "The theme picker stays open through its menu handoff, onboarding animation is smoother, and Windows chat scrolling is better aligned.",
      "Bundled system prompts are protected as part of Stella, keeping the default experience consistent between installs.",
    ],
  },
  {
    date: "2026-08-10",
    title: "v0.1.21 – v0.1.24",
    tags: ["New", "Polish"],
    highlights: [
      "Dictation now sets up its local speech model quietly in the background, with cloud transcription ready while the download finishes.",
      "Home groups conversations by when you used them — Today, Yesterday, the previous week, the previous month, and older.",
      "Settings now live in Stella's durable home folder, separate from replaceable app and browser-session data.",
    ],
    more: [
      "Realtime voice recovers more reliably around interruptions, tool use, and longer conversations.",
      "Agent cards are calmer and less repetitive, with cleaner identity treatment.",
      "External agent engines load their agent roster reliably in packaged builds.",
    ],
  },
  {
    date: "2026-08-09",
    title: "v0.1.13 – v0.1.20",
    tags: ["New", "Polish"],
    highlights: [
      "A new aurora crescent-S identity now carries across the desktop, mobile app, browser extension, and animated shell.",
      "Helper-agent work can open in its own chat tab, so you can inspect the full conversation and browser activity behind a task.",
      "Plans and usage were rebuilt around what each plan can do, with a one-time Free allowance and clearer media access.",
    ],
    more: [
      "Browser and computer-control sessions are isolated by task, with stale tabs fenced off before they can receive actions.",
      "Settings and Plan & usage now open as focused dialogs, while the compact model picker stays close to the composer.",
      "Background conversation tabs show an unread dot when new work arrives.",
      "Connectors are searchable, and advanced users can add or remove MCP connections from Stella's local runtime.",
      "Memory context can be switched off when you want a conversation to start without recalled history.",
      "Stopping a task feels immediate while Stella finishes the shutdown safely behind the scenes.",
      "Model routing, reasoning, and rate-limit recovery are steadier, including direct DeepSeek V4 Flash support.",
      { text: "More of the desktop and mobile experience is translated, including new billing, agent-tab, and working-state copy.", product: "Mobile" },
    ],
  },
  {
    date: "2026-08-06",
    title: "v0.1.0 – v0.1.12",
    tags: ["New"],
    highlights: [
      "Stella v2 introduces a redesigned desktop app with a new agent runtime and workspace.",
      "Start a live voice conversation straight from the composer and keep talking while Stella works with tools.",
      "Conversation tabs and history make it easy to keep several chats open and move between them without losing your place.",
    ],
    more: [
      "Apps Stella builds run as real local projects, stay alive while you use them, and show their current status.",
      "The in-app browser can start from the Stella browser extension and act inside frames with more dependable tab tracking.",
      "The model picker was rebuilt around a clear provider list, direct sign-in, Stella modes, and the model actually in use.",
      "Stella can switch orchestration modes and preserve nested helper-agent history across restarts.",
      "Images can be described for text-only agents, so visual context still reaches the right part of a task.",
      "Connected apps execute through Stella's local runtime with stricter schema checks and safer browser-session handling.",
      "Packaged macOS and Windows builds gained bundled runtimes plus a long pass of startup, signing, extraction, and update fixes.",
      { text: "On-demand dictation and voice tools arrived on mobile, alongside more dependable desktop bridging.", product: "Mobile" },
    ],
  },
  {
    date: "2026-07-28",
    title: "v0.0.447 – v0.0.448",
    tags: ["New", "Polish"],
    highlights: [
      "A new shell layout — the left sidebar is gone, the top bar spans the main window, and the right panel is now the home for Tasks, Search, Files, and Apps.",
      "Right-click the dial again to jump between those sections, or search your workspace from it.",
      "Settings and Models live in the right sidebar now, with account and settings kept as separate controls.",
    ],
    more: [
      "Canvas and Media are combined into one Files section.",
      "User apps open inside the Apps section of the right panel.",
      "On a narrow window, the workspace panel can take the full view.",
      "Desktop updates now pull from Git instead of source packs.",
      "Better text contrast in Solstice dark, and clearer user-message bubbles.",
      "The model picker remembers catalogs between opens, and shows clearer errors.",
      "Long chats stay snappy with a cap on how much history stays loaded.",
    ],
  },
  {
    date: "2026-07-24",
    title: "v0.0.440 – v0.0.446",
    tags: ["New", "Polish"],
    highlights: [
      "Select multiple areas of your screen — each one becomes its own chip on your message.",
      "The Media tab is now a place to browse what Stella made, not a generation studio.",
      "Stella can wait for long background work and wake herself when it finishes.",
    ],
    more: [
      "Apps you build stay open as you move around, and Apps takes you back to the last one.",
      "Non-image attachments show as tidy document chips.",
      "Activity files tuck behind a disclosure, so busy tasks stay readable.",
      "Image generation is more durable — it can survive restarts and recover cleanly.",
      "Auto-scroll follows the whole live reply, not just the bottom edge.",
      "Composer and sent-message context chips look and behave the same.",
    ],
  },
  {
    date: "2026-07-17",
    title: "v0.0.431 – v0.0.439",
    tags: ["New", "Polish"],
    highlights: [
      "Stella can spin up helper agents that report back — Activity shows them nested under the work that started them.",
      "Open a task's own chat to follow along, without interrupting the main conversation.",
      "Memory recall got a big upgrade, so Stella finds the right past context faster.",
    ],
    more: [
      "Agents write their own progress updates instead of auto-generated blurbs.",
      "The model list can refresh live from providers, including xAI sign-in.",
      "Model catalogs recover more reliably after a restart.",
      "Interrupted work can restart and continue from where it left off.",
      { text: "Desktop shell and Store adapt better inside the phone app, with simpler Social navigation.", product: "Mobile" },
    ],
  },
  {
    date: "2026-07-11",
    title: "v0.0.398 – v0.0.430",
    tags: ["New", "Polish"],
    highlights: [
      "The model picker got a brand-icon rail, so finding OpenAI, Anthropic, Grok, and friends is faster.",
      "Search past chats and transcripts with full-text search.",
      "Hover an Activity row to attach that task as context for your next message.",
    ],
    more: [
      "Grok 4.5 shows up in the provider picker.",
      "Connectors are safer — Stella brokers actions without exposing your session credentials.",
      "Chat scrolling follows along more reliably again.",
      "Activity rows stay accurate when work resumes, with cleaner completion cards.",
      { text: "Mid-run task decorations sync to Stella on your phone.", product: "Mobile" },
    ],
  },
  {
    date: "2026-07-06",
    title: "v0.0.385 – v0.0.397",
    tags: ["New", "Polish"],
    highlights: [
      "Connect apps right from the chat — when Stella needs Gmail, Slack, Notion and more, she offers a one-click connect card and keeps working in the meantime.",
      "Stella can now hook up your browser on the spot too, with a connect card that retries automatically once the extension is installed.",
      "Files Stella surfaces show up as clickable links you can open right from the chat.",
    ],
    more: [
      "Stella remembers past conversations better, so she can pull up relevant context on her own.",
      "Steadier streaming text — no more two-letter starts followed by a dump.",
      "The Ultra plan badge no longer flickers.",
      "Stella stays connected to your phone during long, quiet runs.",
      "Smoother handling when an AI model declines or switches, with a heads-up in the chat.",
      "Lots of reliability fixes across long conversations, updates, and background tasks.",
    ],
  },
  {
    date: "2026-07-02",
    title: "v0.0.373 – v0.0.384",
    tags: ["New", "Polish"],
    highlights: [
      "The Activity area is now an expandable per-task tray — see each task's live files and progress as it works.",
      "Tap any image you've attached to a message to view it full-size.",
    ],
    more: [
      "Smoother, more evenly paced streaming text.",
      "The 'working…' indicator is steadier — it holds until the first words appear and through pauses between steps.",
      "The composer activity pill is back, shown while the left sidebar is collapsed.",
      "Canvas pages stay loaded when you close and reopen the side panel.",
      "The model picker always shows Stella's preset modes and validates your recent picks.",
      "Tighter spacing between back-to-back messages from the same sender.",
    ],
  },
  {
    date: "2026-06-30",
    title: "v0.0.362 – v0.0.372",
    tags: ["New", "Polish"],
    highlights: [
      "Assistant messages now have a collapsible activity trace, so you can peek at the tools Stella used.",
      "Newer, smarter models are available, including the latest Anthropic Opus and Fable.",
    ],
    more: [
      "The right panel is now transparent, letting the background gradient show through.",
      "Open a schedule's details straight from the left sidebar.",
      "Running tasks are ordered newest-first and stay put instead of jumping around.",
      "Dictation waits for your words to finish transcribing before sending, and supports longer recordings.",
      "One-shot answers can fall back across models instead of failing, while your own model picks fail loudly rather than silently swapping.",
      "OpenRouter images now generate through a dedicated image pipeline.",
      { text: "Reasoning summaries and activity now sync to Stella on your phone.", product: "Mobile" },
    ],
  },
  {
    date: "2026-06-28",
    title: "v0.0.355 – v0.0.361",
    tags: ["New", "Polish"],
    highlights: [
      "When Stella keeps working in the background, you now see a live card in the chat (and a small activity pill in the composer) so you always know what's running.",
      "The activity list shows rolling progress summaries for each task as it goes.",
      "Finished reports from Stella now render as a polished page right in the chat.",
      "The branded Stella mode picker is back, including Vision for image-aware chats.",
    ],
    more: [
      "Chat no longer shakes or bounces when the side panel slides open.",
      "On Windows, the window controls moved up to the top-right next to the panel toggles.",
      "Chat cards blend more cleanly into the surface around them.",
      "Updated audio generation for Stella's media.",
      "Light and Dark themes no longer show stray gradient blobs.",
      "Fixed a clipped bottom edge on icon-only message rows.",
      { text: "Stella for iPhone stays in sync with background work on your desktop, with more reliable sign-in.", product: "Mobile" },
    ],
  },
  {
    date: "2026-06-25",
    title: "v0.0.351 – v0.0.354",
    tags: ["New", "Polish"],
    highlights: [
      "A redesigned workspace — the full window is now a cleaner main-and-side layout, with a collapsible left sidebar and a single floating display panel.",
      "The left sidebar got a tidy-up: your plan shows next to your name, sections stay short with 'View all' on hover, and the account row was reworked.",
      "Web search results now show images right in the chat.",
    ],
    more: [
      "Smoother chat: streaming replies glide in, auto-scroll follows along naturally, and the view no longer jumps when you send while scrolled up.",
      "Chat headings are clearly larger than body text, with cleaner list spacing.",
      "The model picker is simpler — a default plus real-model overrides.",
      "Models open in a quick popover that warms up as you reach for it.",
      "Stella has better memory recall while you work.",
      "Composer gained a New Chat action, and the running-tasks chip and cadence reports were removed for a calmer interface.",
      "The pasted-text chip now shows its content on hover in sent messages too.",
    ],
  },
  {
    date: "2026-06-13",
    title: "v0.0.348 – v0.0.350",
    tags: ["New", "Polish"],
    highlights: [
      "Canvas library — a home for all the pages Stella builds for you.",
      "Stella can group related work, search past conversations, and run multi-step workflows.",
    ],
    more: [
      "Stella no longer leaves background processes running after you close it.",
      "Store installs are safer, skipping protected files, and uninstalls are more reliable.",
      "Better conversation search that ranks by how well things match.",
      "Screen-capture failures now show a clear message, with a fallback.",
      "The launch screen colors match the Pearl and Noir themes.",
      "Retired the old apps gallery in favor of the simpler Apps page.",
    ],
  },
  {
    date: "2026-06-10",
    title: "v0.0.345 – v0.0.347",
    tags: ["New", "Polish"],
    highlights: [
      "Paste images straight into the composer, or attach them by path.",
    ],
    more: [
      "Attaching and sending lots of images is much faster, with smarter resizing for big pictures.",
      "Oversized images are handled gracefully so Stella can still view them.",
      "Streaming text wraps up cleanly even when Stella pauses to use a tool.",
      "Tasks no longer flash 'Done' in the middle of a longer job.",
    ],
  },
  {
    date: "2026-06-10",
    title: "v0.0.343 – v0.0.344",
    tags: ["New", "Polish"],
    highlights: [
      "Onboarding is now a guided, interactive five-act walkthrough that shows Stella in action.",
      "A refreshed look — elegant Cormorant headings, a custom Stella icon set, and simpler text-only chips in the top bar.",
    ],
    more: [
      "The 'working…' indicator now stays visible while Stella's answer streams in, with thinking labels that change each turn.",
      "The pasted-text chip stays open while you hover so you can scroll through it.",
      "Stella's memory keeps everything tidier behind the scenes for more reliable recall.",
    ],
  },
  {
    date: "2026-06-09",
    title: "v0.0.341 – v0.0.342",
    tags: ["Polish"],
    highlights: [
      "Stella's replies now sweep in with a smooth left-to-right reveal as she writes.",
      "The radial dial now shows the icon of the app you're hovering over.",
    ],
    more: [
      "Stella starts up and runs noticeably lighter on Windows.",
      "Long conversations stay fast — older history quietly slims down in the background.",
      "Picking a window to capture feels snappier.",
      "Smoother chat scrolling, including middle-click panning.",
      "Settings buttons got a styling pass.",
      "Updating Stella while she's changing herself is more dependable.",
    ],
  },
  {
    date: "2026-06-08",
    title: "v0.0.334 – v0.0.340",
    tags: ["New", "Polish"],
    highlights: [
      "A fresh coat of paint — Stella's desktop moved to a flat, Mac-native look, with new Light and Dark themes joining the gradient and colorful ones.",
      "Copy and read-aloud buttons now sit right below each of Stella's messages.",
      "Set up phone connections by scanning a QR code.",
      "Click your pet to open and close the mini window.",
      "Long pastes collapse into a neat chip instead of flooding the message box, and a selected area of your screen attaches as a chip too.",
    ],
    more: [
      "App updates are much more dependable — they can pick up where they left off and retry flaky downloads.",
      "Back-to-back replies from Stella are grouped together in the chat.",
      "Chat holds its place when you scroll up to load older messages.",
      "The connection between Stella and your phone is now encrypted.",
      "Voice connection problems now show up as a clear notification.",
      "The model picker is a simpler list, grouped by who makes each model.",
      "Light mode got a cleaner white-and-gray treatment.",
    ],
  },
  {
    date: "2026-06-07",
    title: "v0.0.325 – v0.0.333",
    tags: ["New", "Polish"],
    highlights: [
      "Updating Stella is friendlier — changes show up as a pending card you can apply when you're ready.",
      "The Activity list now separates what's still running from what's done, and running tasks show as a small chip near the message box.",
      "Stella can now work with iMessage.",
      "A big speed push: Stella opens faster, uses less memory, and goes easier on lower-end computers.",
    ],
    more: [
      "Lots of Windows fixes: window capture, voice, dictation, and faster screenshots.",
      "Activity items show little context chips so you can tell what each task touched.",
      "Stella prefers polished, shareable results and rambles less when wrapping up.",
      "Chats resume properly after a restart.",
      { text: "Telegram messages flow through more reliably.", product: "Backend" },
    ],
  },
  {
    date: "2026-06-06",
    title: "v0.0.323 – v0.0.324",
    tags: ["Polish"],
    highlights: [
      "The Connect screen and app list are now left-aligned and easier to scan.",
      "Fresh emoji packs, generated from richer reference images.",
    ],
    more: [
      "Stella is better at picking up the right context from your computer and skipping things you're no longer working on.",
      "Onboarding does a better job getting to know you from what's already on your computer.",
      { text: "X (Twitter) integration: connect your account and let Stella read and post on your behalf.", product: "Backend" },
      { text: "Telegram and Discord get smoother message delivery, with streaming replies in Telegram.", product: "Backend" },
      { text: "Linq connector can now fetch attached media from messages.", product: "Backend" },
      { text: "Direct messages on Discord now route through a dedicated gateway.", product: "Backend" },
    ],
  },
  {
    date: "2026-06-05",
    title: "v0.0.321 – v0.0.322",
    tags: ["New", "Polish"],
    highlights: [
      "Meeting recording — Stella can capture and summarize your meetings.",
      "Finished voice chats now wrap up with a tidy summary.",
      "You can give Stella a personality, with easy presets, and the one you pick sticks.",
      { text: "Stella for iPhone got a ground-up native Swift rewrite — snappier launch, native scroll and chat, polished composer and indicators.", product: "Mobile" },
    ],
    more: [
      "Stella starts up faster on Windows, with fewer freezes.",
      "Settings and the welcome screen open more quickly.",
      "The 'working…' indicator now sits right below Stella's messages.",
      "Stella remembers more of your setup throughout a conversation.",
      "Voice chats can use more of Stella's abilities.",
      "Smoother performance while the radial menu is open.",
      "Less unnecessary background activity.",
      "Stella has a clearer sense of what she is and how to connect your apps.",
      { text: "Fixed a blank-window bug on Windows after install.", product: "Launcher" },
      { text: "Windows shortcuts now carry the right app identity, so notifications and taskbar grouping look right.", product: "Launcher" },
      { text: "Onboarding welcome page is generated on the backend now, decoupled from desktop builds.", product: "Backend" },
      { text: "Duplicate connector channel connections are handled cleanly.", product: "Backend" },
    ],
  },
  {
    date: "2026-06-04",
    title: "v0.0.314 – v0.0.320",
    tags: ["New", "Polish"],
    highlights: [
      "Point at part of your screen and leave a note for Stella right where it matters.",
      "New built-in skills for X, YouTube content, rewriting text to sound human, and Apple Reminders & Notes.",
      "Stella can set up app access and accounts more on her own.",
    ],
    more: [
      "Clearer Discord setup instructions, and Telegram links work again.",
      "Brought back the controls in the mini display sidebar.",
      "Switching in and out of Home feels smoother, and chat scrolling behaves better afterward.",
      "More reliable startup, taskbar and tray icons, and text selection on Windows.",
      "The Store and Billing screens load more lightly, so startup is faster.",
      "The workspace strip stays open a little longer before tucking away.",
      "Body text is a touch bolder and easier to read.",
      "Stella's personality stays consistent through long conversations.",
      { text: "Reinstalls preserve more of your existing setup.", product: "Launcher" },
      { text: "Connectors keep your message contents private to the conversation that owns them.", product: "Backend" },
      { text: "Built-in Discord DM gateway, so Stella can hold direct-message conversations there.", product: "Backend" },
      { text: "Tighter anti-abuse limits for the free anonymous tier.", product: "Backend" },
    ],
  },
  {
    date: "2026-06-03",
    title: "v0.0.313",
    tags: ["New", "Polish"],
    highlights: [
      "Mini window got a dedicated lean entry point for faster, lighter launches.",
      "On Windows, closing Stella can now minimize it to the system tray instead of fully quitting.",
      "The active conversation now reloads instantly more often.",
    ],
    more: [
      "First chat startup is faster.",
      "Mini window stays always-on-top more reliably on Windows.",
      "Toasts can appear over embedded website views.",
      "Release packages no longer include empty placeholder state folders.",
      "Unused preference cleanup keeps settings simpler.",
      { text: "Old per-install state folders are no longer carried along by the installer.", product: "Launcher" },
      { text: "Kimi K2 P6 now runs on the priority tier for snappier replies.", product: "Backend" },
    ],
  },
  {
    date: "2026-06-02",
    title: "v0.0.295 – v0.0.312",
    tags: ["New", "Polish"],
    highlights: [
      "Custom overlay theme — Stella redesigns can now apply live to a Custom theme.",
      "Local dictation gained Parakeet C++ support.",
      "Grok Composer became a supported external model option.",
    ],
    more: [
      "Restored conversations are preserved more reliably on boot.",
      "Stella is better at honoring your exact intent when delegating work.",
      "Theme self-updates reload correctly.",
      "Store installs from code artifacts are more robust.",
      "Image attachments are recognized more reliably.",
      "Upgrade and provider dialogs no longer feel cramped.",
      "Secrets are redacted more thoroughly from memory.",
      { text: "Resetting Stella now also cleans up the processes the installer owns.", product: "Launcher" },
      { text: "The Parakeet local dictation model is downloaded during install, so it's ready when you turn it on.", product: "Launcher" },
      { text: "Long-running cross-device chats are watched more efficiently.", product: "Backend" },
      { text: "Store artifact publishing is more resilient.", product: "Backend" },
    ],
  },
  {
    date: "2026-06-01",
    title: "v0.0.287 – v0.0.294",
    tags: ["New", "Polish"],
    highlights: [
      "Managed image generation waits for results and surfaces failures more clearly.",
      "Stella can use a private search fallback when needed.",
      "Voice provider settings got a refinement pass.",
      "Recent apps and window detection are faster.",
      { text: "Computer chat on iPhone now streams replies live, and stays reconnected across socket drops.", product: "Mobile" },
    ],
    more: [
      "Mobile chat retries are deduped, and mobile developer artifacts stay gated.",
      "Desktop update state is tracked more clearly.",
      "Image generation starts without blocking the chat.",
      "Windows development and app hot paths are lighter.",
      "App context chips gained better accessibility text.",
      "Task status updates after sending input are more accurate.",
      { text: "Computer entry moved from the top bar into the sidebar; short chats top-align cleanly.", product: "Mobile" },
      { text: "Keyboard avoidance behaves consistently in chat.", product: "Mobile" },
      { text: "App Store submission id configured; mobile bumped to 1.0.5.", product: "Mobile" },
      { text: "Launcher now bundles ripgrep, with looser payload validation.", product: "Launcher" },
      { text: "Image generation tracks job status and handles stale failures.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-31",
    title: "v0.0.282 – v0.0.286",
    tags: ["Polish"],
    highlights: [
      "Settings are now translated across all supported languages.",
      "The composer placeholder now simply says \"Do anything.\"",
    ],
    more: [
      "User-message context chips and chat typography were tightened up.",
      "Reporting schedules are more reliable.",
      "Windows keeps Stella's available actions more reliably after startup.",
      "More app startup code was reorganized for long-term stability.",
      "Mobile bridge readiness checks are more reliable.",
      "Store publish metadata is more private.",
      "Self-update restart indicators and timing are cleaner.",
      "Home display model picker is cleaner without extra selection checkmarks.",
      "Onboarding project discovery improved.",
      { text: "Mobile dismisses the keyboard on send, hardens cold-start bridge connect, and caps desktop wake at ~15s.", product: "Mobile" },
      { text: "Forced-theme glass contrast is fixed and settings rows are de-carded; bumped to 1.0.4.", product: "Mobile" },
      { text: "Managed realtime voice usage is now tracked for billing.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-30",
    title: "v0.0.272 – v0.0.281",
    tags: ["New", "Polish"],
    highlights: [
      "App creation can now start from the Apps empty state with a prefilled prompt.",
      "Google integrations now use the connected-app catalog.",
      "Cadence reports can be toggled once browser discovery is available.",
      "Store publishing helpers are back.",
    ],
    more: [
      "Desktop updates recover and cancel more cleanly when something goes wrong.",
      "Onboarding welcome screens render from Stella's latest content and behave more reliably.",
      "Display tab add menu and home engine controls were restored and polished.",
      "Theme switching no longer flips unexpectedly when closing the picker.",
      "Source imports use one clearer flow.",
      "The app internals were reorganized to make future UI work cleaner.",
      { text: "Fixed a Computer-tab crash when unpaired; bumped to 1.0.3.", product: "Mobile" },
      { text: "Installer fetches the full desktop release history so rollbacks have more options.", product: "Launcher" },
      { text: "Onboarding welcome HTML is now generated on the backend, grounded in Stella's capabilities.", product: "Backend" },
      { text: "Composio integration sessions are fixed.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-29",
    title: "v0.0.267 – v0.0.271",
    tags: ["New", "Polish"],
    highlights: [
      "Store releases can now be published from selected source changes.",
      "External agent runs can overlap when needed.",
      "Desktop updates now collect better timeout diagnostics.",
      "Self-mod undo notices are preserved even when hidden.",
    ],
    more: [
      "macOS permission reset flows work more reliably.",
      "Computer permission requests go through the host app cleanly.",
      "Chat follow-up scrolling is steadier.",
      "Windows mini-window lag and Store handoff bugs were fixed.",
      "The self-change transition is calmer, using a blur and band sweep instead of a ripple.",
      "Stella's development server now stays on a fixed port.",
      { text: "Windows installs retry uninstall removal on transient file locks.", product: "Launcher" },
      { text: "Public store integration payloads are slimmer, and Store releases require source packs.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-28",
    title: "v0.0.258 – v0.0.266",
    tags: ["New", "Polish"],
    highlights: [
      "Mobile can now sync computer-chat artifacts from the desktop.",
      "The mobile bridge exposes model lists and connected providers.",
      "Codex and Claude Code engines gained a thinking-effort control.",
      "Stella now keeps memory in markdown files and drops the older memory store.",
      "Local crash and process-lifecycle logs make troubleshooting easier.",
      { text: "iPhone app got a major polish pass: taller branded top bar, native-feel desktop bridge, top-bar Computer toggle with inline pairing and a floating menu, and artifact cards with a top-sheet viewer.", product: "Mobile" },
    ],
    more: [
      "Broken desktop installs can self-heal by repairing the desktop binary.",
      "Media history, audio, deletion, and tab selection were cleaned up.",
      "The mini window now opens at Home consistently.",
      "Top-bar controls stay visible at narrow widths.",
      "Chat no longer shakes when the display panel opens after reload.",
      "Mobile chat sync filtering and discovery paths were fixed.",
      "Engine runner cleanup, recovery, and secure key storage were improved.",
      { text: "Chat list migrated from FlashList to Legend List v3 for steadier long-thread performance.", product: "Mobile" },
      { text: "Theme colors aligned with desktop and the soft/flat gradient is now visible.", product: "Mobile" },
      { text: "Top-bar seam fixed by sharing one app backdrop; mobile bumped to 1.0.2.", product: "Mobile" },
      { text: "Designer now uses Claude Opus 4.8.", product: "Backend" },
      { text: "Convex-side mobile reply storage was removed (mobile replies are transient now).", product: "Backend" },
    ],
  },
  {
    date: "2026-05-27",
    title: "v0.0.254 – v0.0.257",
    tags: ["New", "Polish"],
    highlights: [
      "Model controls moved into the display sidebar, with a wider and cleaner engine picker.",
      "Codex engine support reached closer parity with Stella's other engines.",
      "Stella gained a source-pack update flow.",
      "Display surfaces got softer Apple-style depth and lighter shadows.",
    ],
    more: [
      "Chat text rendering is steadier during window resizing.",
      "Queued follow-ups clear correctly after failed runs.",
      "Inline artifact selection works better.",
      "Mini Ask Stella selection chips no longer go stale.",
      "Restricted-model toasts and model picks are more reliable.",
      "Native helper refresh and macOS dev permission relaunch flows were fixed.",
      "Crash screens now catch more local app errors.",
      { text: "Removed the global TypeScript install step, and interrupted launcher downloads can now be resumed.", product: "Launcher" },
      { text: "Store source-pack releases are now supported end-to-end, with a neutral /api/stella/relay endpoint.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-26",
    title: "v0.0.250 – v0.0.253",
    tags: ["New", "Polish"],
    highlights: [
      "Cadence reports now appear as chat artifacts.",
      "Settings moved into the top-bar navigation, and Stella can ask for your nickname.",
      "Reduce Motion setting added.",
      "Workspace actions and reports were reworked into a cleaner flow.",
      "A settings menu now appears next to Sign in when signed out.",
    ],
    more: [
      "Chat workspace strip spacing and user-message padding were tightened.",
      "Old chat errors no longer replay unexpectedly.",
      "Store web toasts now bridge into the desktop.",
      "External-agent failures are handled more gracefully.",
      "Display-sidebar right-click toggling and code-block scroll jitter were fixed.",
      "Self-change visuals are skipped when Stella is hidden.",
      "Apps and Social empty states got a polish pass.",
      { text: "Installer provisions tsgo globally so users don't carry a local copy, with native-helper fallback when needed.", product: "Launcher" },
      { text: "Auth schema regenerated for Better Auth v0.12, with static JWKS support.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-25",
    title: "v0.0.245 – v0.0.249",
    tags: ["New", "Polish"],
    highlights: [
      "Codex and Claude Code engine paths landed.",
      "Claude Code model selection added.",
      "Settings → Models folded into the Engine display tab.",
      "User apps now open under their own `/apps` pages, and the Apps nav dot lights up when Stella scaffolds something new.",
      "Bundled skills reconcile into your local Stella folder on launch.",
    ],
    more: [
      "Windows computer automation and native-helper update paths are more reliable.",
      "Engine selection, model assignment, and engine-specific pickers were cleaned up.",
      "Onboarding import and theme steps were polished.",
      "Third-party session and schedule imports were fixed.",
      "Interrupted Claude Code turns resume better.",
      "Self-mod runs survive continuations more reliably.",
      { text: "Launcher got a migration importer, polished settings layout, and quieter installer messages; the third-party import was removed.", product: "Launcher" },
      { text: "“Erase everything” now also wipes ~/.stella so the durable home actually resets.", product: "Launcher" },
      { text: "Signed-in free users can now use media features.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-24",
    title: "v0.0.237 – v0.0.244",
    tags: ["New", "Polish"],
    highlights: [
      "Low-resource desktop launch mode added.",
      "Mini window attach mode added.",
      "Stella uses custom Windows chrome and shows Windows app icons in context chips.",
      "Clean desktop updates now have a faster path.",
      "The left sidebar can be collapsed by dragging from its right edge.",
    ],
    more: [
      "Windows startup work was reduced, and desktop device-key mismatches can recover.",
      "Duplicate toasts are deduped instead of stacking.",
      "Display panel layout state, sidebar motion, and sidebar spacing were refined.",
      "Desktop release packages now include the hydrated payloads they need.",
      "Low-resource preview loading and desktop build output were fixed.",
      "macOS edit shortcuts work again.",
      "Sidebars and workspace cards regained tasteful glass depth without excess blur.",
      { text: "Launcher gained low-resource mode, cleans up Stella processes before reinstalls, and skips install-time desktop dependency setup.", product: "Launcher" },
      { text: "Standard model routing refactored across OpenAI and OpenRouter, with simpler model modes.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-23",
    title: "v0.0.232 – v0.0.236",
    tags: ["New", "Polish"],
    highlights: [
      "Locked computer use — Stella can now keep computer-control work more contained when needed.",
      "General settings now includes a macOS font-smoothing toggle.",
      "Stella state moved into your home folder, making local app data more predictable across installs.",
    ],
    more: [
      "Chat now auto-focuses the composer, with softer focus styling.",
      "Sidebar navigation and the account footer were reorganized for a cleaner layout.",
      "The feedback prompt now only appears once.",
      "The workspace strip stays hidden on Home where it does not belong.",
      "Connector cleanup is more reliable after a connected-app session ends.",
      "Windows startup, shutdown, and background worker reliability improved.",
      "Onboarding no longer overflows the viewport, and global shortcuts pause during onboarding demos.",
      "Settings and app startup are faster.",
      "Native helper release publishing and installer launch paths were fixed.",
      { text: "Launcher calls the Electron installer directly during setup, with polished install banners.", product: "Launcher" },
    ],
  },
  {
    date: "2026-05-22",
    title: "v0.0.211 – v0.0.231",
    tags: ["New", "Polish"],
    highlights: [
      "Composer now has a New Chat action.",
      "The display sidebar can open straight into a launcher from Home.",
      "The phone Connect dialog now starts with a clearer two-step download + pair flow.",
      "Discover is simpler: one compact mixed stream instead of a wall of chips.",
    ],
    more: [
      "Chat feels steadier: fewer message flashes, better queued-message cleanup, fewer resize loops, and no double-jump after follow-ups.",
      "Streaming text and emoji rendering are smoother.",
      "The working indicator no longer gets stuck after resuming.",
      "Onboarding completion now persists correctly.",
      "Updates refresh native helpers and stop chasing personal skill state.",
      "Mobile connector follow-ups work more reliably.",
      "Shell and composer glass surfaces are faster, with lighter tint-only panels.",
      "Composer add menu was reordered and simplified.",
      "Display sidebar delete confirmation is simpler, and fresh Discover reports get a subtle unread dot.",
      { text: "Launcher pins native helpers to the desktop release manifest and explains incomplete install steps.", product: "Launcher" },
    ],
  },
  {
    date: "2026-05-21",
    title: "v0.0.192 – v0.0.210",
    tags: ["New", "Polish"],
    highlights: [
      "New Engine onboarding phase for technical users.",
      "The workspace strip got overflow actions and a clearer Open panel for suggestions and discovery.",
      "Pearl is now the default desktop theme for new users, with Pearl made whiter and Noir made blacker.",
      "The \"Hey Stella\" wake word model was updated.",
    ],
    more: [
      "Onboarding capabilities, theme, engine, and permissions flows got a broad polish pass.",
      "The Engine onboarding phase now shows Stella correctly and advances without lag.",
      "Chat typography is lighter and more consistent, with tighter message sizing and smoother working indicators.",
      "Radial capture no longer creates duplicate thumbnails, and removed composer capture context was restored.",
      "Desktop Google sign-in uses a more reliable callback flow.",
      "Update install prompts and changed-file inspection are clearer.",
      "Top shell/sidebar spacing, update pill typography, and shell breakpoint animations were tightened.",
      "A window-listener leak was fixed.",
      { text: "Pearl is now the default mobile theme too, matching desktop.", product: "Mobile" },
      { text: "Quieter update affordance and unblocked in-settings install action.", product: "Launcher" },
      { text: "Desktop social auth callback added.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-20",
    title: "v0.0.178 – v0.0.191",
    tags: ["New", "Polish"],
    highlights: [
      "Settings → Models and the composer model picker got a cleaner redesign, with the real model name shown on every Stella tier row.",
      "Display tabs now remember their history, so reopening the panel feels less like starting over.",
      "Canvas previews use compact tab-style chips instead of bulky rail thumbnails.",
      "The chat surface is getting a workspace strip, so conversation-specific work can stay easier to find.",
      "Workspace section toggles now live in the Open card header, closer to the work they control.",
      "Media and Canvas tabs got calmer, more useful empty/loading states and cleaner history controls.",
      { text: "Streaming word-fade reveal added to mobile assistant messages, with markdown rendered via react-native-nitro-markdown.", product: "Mobile" },
      { text: "Sign in with Apple lands on iPhone, using the native Apple flow.", product: "Mobile" },
    ],
    more: [
      "Stella shuts down and updates more reliably.",
      "Chat text reveals more smoothly word by word, and extra trailing divider lines no longer appear in assistant messages.",
      "The Chat-tab Activity panel is quieter and holds its layout better in narrow sidebars.",
      "Agent activity text is clearer when Stella updates you on progress.",
      "Claude Code replies now persist correctly.",
      "Developer sign-in links and local launch metadata got cleanup.",
      "Settings and model picker polish: no more double-selected Stella tiers, and picking a model no longer makes the submenu flash.",
      "General settings and connected-provider controls got a cleaner layout.",
      "Shell and display-sidebar resizing feel smoother, with a cleaner divider.",
      "The Store side panel layout was fixed.",
      "Streaming chat messages no longer re-fade after they finish.",
      "Media tab errors now show as toasts instead of awkward inline text.",
      "The sidebar footer is cleaner, without the extra divider or sticky selected state on the toggle.",
      "Expanded display-panel chat better matches the main chat width.",
      "The workspace strip stays visible in expanded display-panel chat.",
      "The Store tab inside the display sidebar has a calmer publish flow.",
      "The display sidebar confirmation flow was tidied up.",
      { text: "Computer-tab composer expansion, scroll readjust, and keyboard flicker fixes on mobile.", product: "Mobile" },
      { text: "Push notifications unregister cleanly on sign out.", product: "Mobile" },
      { text: "Meets App Store AI disclosure rules for consent, dictation, and microphone access.", product: "Mobile" },
      { text: "Hardened launcher install manifest writes.", product: "Launcher" },
      { text: "Apple sign-in backend support and a public auth URL for Google callbacks and magic links.", product: "Backend" },
      { text: "Mobile push token unregister endpoint added.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-19",
    title: "v0.0.169 – v0.0.177",
    tags: ["New", "Polish"],
    highlights: [
      "Sign in with Google is now available in the desktop app.",
      "Native integrations are now backed by Stella's server catalog, with restored integration icons.",
      "Mobile can receive push updates for Stella's activity, and remote mobile chats now cancel correctly.",
      "Stella can open browser tabs in your existing Chrome windows instead of always making a new window.",
      "When you're scrolled away, Stella can show a small peek of the latest reply above the composer.",
      "Memory and screen context now load on demand, so Stella only pulls that context when it actually helps.",
      { text: "Mobile got Google login, a read-aloud playback control, a model picker, an animated working-indicator orb, smoother streaming auto-follow, and a Flat gradient theme mode synced from desktop.", product: "Mobile" },
    ],
    more: [
      "Model controls moved into Settings and the composer menu, and the model picker is faster.",
      "Sidebar footer actions were redesigned with larger, easier-to-hit buttons.",
      "Queued composer messages are smaller and sit more naturally in the composer.",
      "Store packages no longer show an extra OS install confirmation.",
      "Top-bar web controls and the sidebar theme picker were cleaned up.",
      "Desktop chat scrolling is steadier while Stella is replying.",
      "Mobile WebView and bridge behavior is more reliable.",
      { text: "Mobile QR scanner setup fixed; Expo SDK aligned and Convex URLs normalized.", product: "Mobile" },
      { text: "Mobile chat queue/stop controls, capped auto-scroll, and bottom-anchoring on keyboard rise.", product: "Mobile" },
      { text: "Google Workspace OAuth provider, native integration OAuth catalog, and Composio integration support added.", product: "Backend" },
      { text: "Remote turn cancellation state and mobile agent-activity push relay.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-18",
    title: "v0.0.164 – v0.0.168",
    tags: ["Polish"],
    highlights: [
      "Stella's replies now appear more smoothly as she writes, with less jitter.",
      "When Stella makes several images at once, they now appear together in one tidy filmstrip.",
      "Messages that are still being written look cleaner in the chat.",
      "Phone pairing and connected-app setup are smoother.",
      { text: "iPhone got a dedicated Computer tab (replacing the chat/computer pill), a slide-over drawer, server-side dictation, the desktop Stella creature animation, and a working indicator above the composer.", product: "Mobile" },
    ],
    more: [
      "Replies after Stella takes an action now show up reliably, even after a reload.",
      "Follow-up messages now land in the right place instead of being treated like mid-task instructions.",
      "Chat scrolling is steadier while Stella is working, especially near the bottom of a thread.",
      "The chat is less likely to lose its place when new messages, buttons, or results appear.",
      "Mobile sign-in and chat history work more reliably.",
      { text: "Settings open to guests, identity surfaces only when signed in, and the in-app theme tracks Liquid Glass via UIKit.", product: "Mobile" },
      { text: "Composer no longer hides behind the iOS keyboard; recorder waveform actually moves; guest sign-in buttons no longer bounce back.", product: "Mobile" },
      { text: "Computer chat now flows through the paired desktop via a Convex subscription.", product: "Mobile" },
      { text: "Old mobile chat endpoint returns 410 so older clients prompt to update; new mobile transcription route added.", product: "Backend" },
      { text: "Reactive Convex surface for mobile-desktop chat handoff.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-17",
    title: "v0.0.153 – v0.0.163",
    tags: ["New", "Polish"],
    highlights: [
      "More integrations now connect through Stella Connect, including Store add-ons and Google Workspace.",
      "When you add multiple things from the radial menu, Stella keeps them stacked instead of replacing the previous one.",
      "If Stella gets stuck while opening, the splash screen now shows rescue buttons after a short wait.",
      "Some model responses now start appearing sooner instead of waiting for the whole reply to be ready.",
    ],
    more: [
      "Stella formats replies better when you switch between desktop work and connected apps.",
      "Activity row right-side labels stay visible when the display sidebar is narrow.",
      "Smarter handling for Stella's more advanced thinking models.",
      "Fixed typing inside the model-error search box.",
      "Fixed hidden follow-up messages from Stella.",
      "Fewer duplicate background requests when screens load.",
      "Connectors stay on Stella's built-in connection flow after removing a short-lived experiment.",
      "Connector settings now show a more accurate count of available actions.",
      { text: "Stella provider adapter stack replaced with a thin per-provider relay that also forwards images end-to-end.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-16",
    title: "v0.0.150 – v0.0.152",
    tags: ["New", "Polish"],
    highlights: [
      "Sidebar chat now loads older messages when you scroll to the top.",
      "Stella's built-in browser controls are more complete.",
      "Connecting apps is smoother.",
      "Animated SVG illustrations for display sidebar empty states.",
    ],
    more: [
      "Removed an older connector list so app connections use one clearer flow.",
      "Shrunk Media tab mode labels and flipped the submit icon upward.",
      "Up next copy is softer, and missing files fail gracefully.",
      "Stella automatically retries once when a reply comes back empty.",
      "Connector replies keep flowing for the whole conversation instead of stalling mid-thread.",
      "Chat history, file history, and live activity are now separated so long conversations stay cleaner.",
      "Display messages now use their own overlay instead of piggybacking on the chat view.",
      "Interrupting Stella mid-reply is more predictable.",
      "Fixed failing automated tests.",
      { text: "Linq phone numbers are no longer persisted in plaintext; output tokens are no longer capped on managed completions.", product: "Backend" },
      { text: "Ultra plan returned alongside other tiers in billing status; follow-up assistant messages forward back to the originating connector.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-15",
    title: "v0.0.141 – v0.0.149",
    tags: ["New", "Polish"],
    highlights: [
      "Chat home overview redesigned around an Activity layout, with a paginated, virtualized \"See all\" history dialog.",
      "Inline artifact cards get an Open-with menu and a category · format subtitle that swaps to an Open-preview affordance on hover.",
      "A \"Reconnecting to Stella\" toast appears when Stella is trying again, so silent stalls are visible.",
      "If the chat window hangs for 10 seconds, Stella now shows a recovery page instead of staying frozen.",
    ],
    more: [
      "Schedule details dialog restyled to match the Connect dialog aesthetic.",
      "Store side panel typography and empty-state copy polished; Canvas and Media empty-state text nudged up; Media tab drops the \"Make something\" hero copy.",
      "Dictation now goes into the Store text box when you're typing there.",
      "Slowed the task progress summary cadence to 30s (with a 10s kickoff) so it stops chattering.",
      "Tighter chat home overview activity list and hidden scrollbars.",
      "Chat links open directly instead of through an extra confirmation dialog.",
      "Headings and tables render correctly in chat again.",
      "Fixed canvas previews, thumbnails, recent files, and backgrounds.",
      "Dictation works better when Stella isn't the active app.",
      "Radial dial and mini window now behave on macOS fullscreen Spaces.",
      "Stella now shows model usage-limit errors faster.",
      "Reduced chat resize work and reused artifact cards for HTML; paused the social empty-state illustration when offscreen and dropped the cursor shadows.",
      "Chat no longer pins to the absolute bottom during resize bursts.",
      "Follow-up messages are handled more clearly.",
      { text: "Replaced Open-folder with a dedicated Repair page that exposes undo-last-update.", product: "Launcher" },
      { text: "Fireworks Kimi K2P6 no longer duplicates assistant text; Go subscribers get a discounted first invoice via Stripe.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-14",
    title: "v0.0.139 – v0.0.140",
    tags: ["Polish"],
    highlights: [
      "Model picker opens instantly, and unavailable choices are checked reliably.",
    ],
    more: [
      "Auth-error toast routes to the sign-in dialog instead of dumping you on billing.",
      "Fixed the composer's shape after sending and dictation overlapping with already-typed text.",
      "Fixed missing pieces in fast Stella replies.",
      { text: "stella/light becomes available on restricted tiers, with per-model audience flags surfaced.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-13",
    title: "v0.0.135 – v0.0.138",
    tags: ["New", "Polish"],
    highlights: [
      "Inline undo for self-mod commits, with thread-aware reminders so you can roll back a change Stella just made.",
      "Developer file previews collapse into a single \"Code changes\" tab instead of stacking up per file.",
      "Update pill swaps its spinner for a traveling-border loader.",
      "Stella now double-checks updates before marking them installed, and fixes stale update info after restart.",
    ],
    more: [
      "Temporary model errors retry automatically.",
      "Home sidebar hint dismisses on the first right-click.",
      "Hard cap on rendered task progress phrases so they stop piling up.",
      "Music prompts and progress summaries respect your own connected keys.",
      "Chronicle (screen memory) summaries inject on file change instead of every turn.",
      "Background work now sees Stella's latest files while the app is updating itself.",
      { text: "Stella, the Launcher, and Mobile are now all Apache 2.0 licensed.", product: "Launcher" },
      { text: "Dropped the task_summaries action — the runtime owns progress phrases now.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-12",
    title: "v0.0.132 – v0.0.134",
    tags: ["New", "Polish"],
    highlights: [
      "Read aloud: Stella can speak her replies, with a play button on each message and a menu toggle for auto-play.",
      "Realtime voice can use more voice options.",
      "More models now show up in Stella's picker.",
      "Settings got a global search bar and a layout/typography pass.",
      "Subscription upgrades pop a small celebratory dialog.",
      { text: "iPhone got Liquid Glass on drawer and account surfaces, SF Symbols icons, long-press action sheets on assistant replies, a Live Activity for linked-mode requests, and a swipe-dismiss pair sheet.", product: "Mobile" },
    ],
    more: [
      "Radial dial dropdown trimmed to the actions that don't interrupt what you're doing.",
      "Pet bubble shrinks to fit short messages.",
      "Dev startup splash polish; Stella is now Apache 2.0 licensed with a public README.",
      { text: "Settings gained a manual \"Check for updates\" row; the brand header is hidden on the Settings view.", product: "Launcher" },
      { text: "Managed Inworld voice proxy and a /api/voice/tts route for read-aloud playback.", product: "Backend" },
      { text: "Stripe checkout collects tax IDs; anonymous device usage retention shortened to 7 days.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-11",
    title: "v0.0.127 – v0.0.131",
    tags: ["New", "Billing"],
    highlights: [
      "Buy extra usage credit on the billing page when you run low: no need to wait for the monthly reset.",
      "Connect your own AI keys through a polished setup dialog.",
      "Dictation sound controls in settings.",
      "Launcher shows a recovery view when desktop fails to start, plus an option to revert a bad Stella update.",
      { text: "Launcher, Backend, and Mobile split into their own repositories — the foundation for shipping each on its own schedule.", product: "Launcher" },
      { text: "iPhone got an in-app QR scanner for desktop pairing, persistent computer-chat messages, push token registration, and a polished pair/account screen.", product: "Mobile" },
    ],
    more: [
      "Chronicle (screen memory) is now a paid feature.",
      "Seedance replaces the older video generation models.",
      "Paid media (image, voice, video) is gated to subscribers, with a built-in escape hatch to switch to your own keys from the upsell toast.",
      "Default theme in light mode is now Midnight.",
      "The update helper is more tightly locked down.",
      "Windows builds ship with the right native helpers for each platform.",
      "Free and anonymous limits are tighter, and plan limits are easier to adjust.",
      "Dropped Teams and Google Chat connector tiles; fixed the Discord install link.",
      { text: "Mobile push notifications for linked-mode replies.", product: "Backend" },
    ],
  },
  {
    date: "2026-05-10",
    title: "v0.0.115 – v0.0.126",
    tags: ["Polish", "Under the hood"],
    more: [
      "Store side panel and Publish dialog got a UX pass.",
      "Stella applies self-changes with fewer restarts and less visual flashing.",
      "Dev Stella stops prompting for macOS Keychain access on every restart.",
      "Sidebar and page changes refresh more smoothly while Stella updates herself.",
      "More model requests identify themselves as Stella.",
      "Internal reliability groundwork landed.",
    ],
  },
  {
    date: "2026-05-09",
    title: "v0.0.109 – v0.0.114",
    tags: ["New", "Billing"],
    highlights: [
      "Billing moved to a Stripe-hosted Checkout with managed payments, and the screen was redesigned to match the Stella aesthetic.",
      "Local models like Ollama are now first-class options in settings.",
      "Voice and agent model choices are easier to configure separately.",
    ],
    more: [
      "Plan tiers now describe usage in plain language (e.g. \"a few hours a day\") instead of opaque dollar allotments.",
      "Stella now chooses the right thinking level automatically for each request.",
      "Mini window: sidebar hidden, traffic-light placement tuned, and embedded web views fade behind a glass mask.",
      "Bulk model actions in settings, refined model picker layout.",
      "Global social chat is hidden while safety controls mature; some managed usage limits were simplified.",
      "Onboarding fog overlay removed.",
    ],
  },
  {
    date: "2026-05-08",
    title: "v0.0.105 – v0.0.108",
    tags: ["New", "Polish"],
    highlights: [
      "Canvas tab: Stella can answer with a richer visual view when a chart, layout, or interactive page fits better than plain text.",
      "Composer can pull in the area you have selected on screen as context for your next message.",
      "Stella can spin up more specialized helper agents when a task calls for it.",
    ],
    more: [
      "Model picker now collapses to a small set of Stella presets and expands on demand.",
      "Image generation defaults to fast/low settings (you can still crank it).",
      "Desktop updates moved from Settings into a small top-bar pill.",
      "Display sidebar performance and memory tightened; expanded panel hides the rest of the chat instead of bleeding through.",
      "Images created or found during a task are easier for Stella to use in the conversation.",
      "Local image settings now work across agents.",
      "Desktop build system upgraded.",
    ],
  },
  {
    date: "2026-05-07",
    title: "v0.0.104",
    tags: ["New", "Polish"],
    highlights: [
      "Connect integrations got a cleaner setup path.",
      "Scheduled tasks are more flexible and can send native OS notifications when they're done.",
      "Stella Computer on Windows is more native and reliable.",
      "Realtime voice moved to the GA model, with a British accent option and a refreshed prompt.",
    ],
    more: [
      "Long-running Stella sessions are more reliable, including personality, reminders, and memory.",
      "Smoother chat scroll and working indicator in the suggestion row.",
      "Local updates are smoother when Stella changes herself.",
    ],
  },
  {
    date: "2026-05-06",
    title: "v0.0.104",
    tags: ["Under the hood", "Polish"],
    highlights: [
      "Hosted Store now runs embedded in the desktop, replacing the legacy native Store UI.",
    ],
    more: [
      "Chat timeline and social chat virtualized with Legend List: long threads stay snappy.",
      "Desktop shell upgraded.",
      "Sign-in storage is more secure and better isolated.",
      "Native dropdowns now match Stella's own menu styling.",
      "Fixes: non-mac onboarding skips, local dictation startup, safer display links, and restoring capture sources after canceling.",
    ],
  },
  {
    date: "2026-05-05",
    title: "v0.0.94 – v0.0.103",
    tags: ["New", "Polish"],
    highlights: [
      "\"Hey Stella\" voice activation has fewer false starts.",
      "Image generation now runs in the background and shows up in a unified gallery in the display sidebar.",
      "Generated media (images, music, etc.) live in their own sidebar workspace, and previews open in an in-app dialog.",
      "Messages you send while Stella is working now appear inline in the chat.",
      "Stella handles mid-task course corrections more smoothly.",
    ],
    more: [
      "Behind-the-scenes thinking is hidden by default, with advanced controls still in settings.",
      "Store, Pets, and Emoji dialogs aligned with the Connect dialog aesthetic.",
      "Working indicator fades faster when work is done.",
    ],
  },
  {
    date: "2026-05-04",
    title: "v0.0.94 – v0.0.103",
    tags: ["Polish"],
    highlights: [
      "Music generation added.",
    ],
    more: [
      "Working indicator now sits inline below the latest reply instead of in a separate footer.",
      "Cold mini-window summon and splash readiness fixes.",
      "Launcher reinstall now preserves your existing state, and dictation setup re-runs after a reinstall.",
      "Capture overlay no longer fights with radial dictation.",
    ],
  },
  {
    date: "2026-05-03",
    title: "v0.0.91 – v0.0.93",
    tags: ["New", "Polish"],
    highlights: [
      "Wake-word voice activation is back: say \"Hey Stella\" to start a voice session, with a bundled prebuilt listener for macOS and Windows. (Off by default; turn it on in settings.)",
      "AI-generated emoji packs in the Store, alongside user-created pet packs.",
      "Sidebar Models picker: choose Stella's main models without leaving chat.",
      "Stella's voice is dynamic now, seeded from your personality.md.",
      "Display canvas is now inline, with refreshed working-indicator copy.",
    ],
    more: [
      "Replaced the four blue themes with Sage, Crimson, Slate, and Cocoa, and made Pearl and Noir standardized single-mode themes.",
      "Dictation: transcripts always paste straight into the focused app, in-app composer flow polished, OS-wide overlay layout cleaned up, on-device toggle hidden on Intel Macs.",
      "Apple-style elevation polish on dropdowns and popovers; toast and display \"+\" menu match the glass aesthetic.",
      "Pet polish: smoother action arc, click-through outside visible pixels, open preference syncs across windows, default pet renamed to Stella.",
      "Sending chat messages feels faster, and self-updates start with more common helpers ready to go.",
      "Onboarding is smoother, with better step navigation and more useful location setup.",
      "Live Memory now requires sign-in, and Store browsing loads faster and more safely.",
    ],
  },
  {
    date: "2026-05-02",
    title: "v0.0.91 – v0.0.93",
    tags: ["New"],
    highlights: [
      "Floating pet companion in its own window: hatch one with the new pet skill. The pet drives voice mode (replacing the old voice creature overlay) and surfaces status updates.",
      "Pets are now part of the Store catalog.",
      "Home now has a time-ordered Activity strip with an Up Next peek.",
      "Home suggestions are grouped into friendly category pills.",
      "Post-onboarding hints for Connect and Store.",
      "New native dictation_bridge helper for macOS and Windows; push-to-talk dictation refresh.",
    ],
    more: [
      "Scheduling now shows a neat inline receipt after it runs.",
      "Utility actions moved into the sidebar.",
      "New requests queue more gracefully while Stella is already working.",
      "Store releases are easier to review before installing.",
      "File editing is matched more carefully to the model doing the work.",
      "Removed the experimental Snake sidebar app and route.",
    ],
  },
  {
    date: "2026-05-01",
    title: "v0.0.90",
    tags: ["New", "Onboarding"],
    highlights: [
      "Personalized app recommendations during onboarding (with badges prefixed \"Stella may:\").",
      "Stella started laying the groundwork for more languages, with a language picker on the start screen.",
      "Stella can track and apply desktop updates.",
      "Canvas artifacts show up in chat.",
      "Snake game added to the sidebar (and made bigger and easier to play).",
    ],
    more: [
      "Store installs now require explicit confirmation, and uninstalls are more reliable.",
      "Store security review got stricter about network access.",
      "New skills for creating Stella apps, generating media, and extending Stella.",
      "Computer-use sessions are cleaned up daily.",
      "Chat text appears more smoothly, and Social updates feel faster.",
      "Voice sessions understand your screen and chat context better.",
      "Replaced \"Explore ideas\" with skill suggestions; flatter app suggestions dialog rows.",
      "Home hint mouse icon, welcome opens the workspace, badge polish.",
      "Stella's instructions now frame her more clearly as your personal assistant.",
      "Image generation moved into its own media skill.",
      "Settings content centered within the panel.",
    ],
  },
  {
    date: "2026-04-30",
    title: "v0.0.80 – v0.0.89",
    tags: ["New", "Polish"],
    highlights: [
      "Click-to-update launcher: Stella can now check for and install updates on demand, with a manual update check, reinstall option, and a native uninstall confirmation.",
      "Chat home overview now shows your task history with progress summaries.",
      "In-app dictation bar gets a send arrow.",
    ],
    more: [
      "Launcher UI polish and download fixes.",
      "Store integrations now render as App Store-style rows.",
      "Sent user messages animate into the full chat surface.",
      "Display sidebar drops the heavy blur and preserves the active tab when you reopen the panel.",
      "Computer-use works better inside web apps and supports simpler clicks.",
      "Stella now prefers a desktop app over the browser for named consumer services (e.g. Spotify, Slack).",
      "Built-in AI models respond more reliably.",
      "Stella is clearer about when to handle work herself versus delegating.",
      "Fixes: onboarding completion, Store display behavior, first-message bounce, remote connector behavior, and several working-indicator bugs.",
      "Global social chat is disabled while safety controls mature.",
    ],
  },
  {
    date: "2026-04-29",
    title: "v0.0.70 – v0.0.79",
    tags: ["New", "Polish"],
    highlights: [
      "Universal macOS desktop builds: one download works on both Apple Silicon and Intel Macs.",
      "Local Parakeet dictation is now on by default.",
      "Social: unread badges on the Social tab and Friends button; rooms are marked read correctly; global chat excluded from unread counts.",
      "Store: reworked around threaded creator pages and a feature roster, with new visibility tiers, share-with-friends, and chat embeds.",
    ],
    more: [
      "Sign-in dialog redesigned as a single grow-in form with quick links to your inbox.",
      "Modernized dialog styling across the app.",
      "Launch splash stays up until startup is fully ready (no more flash of an empty window).",
      "Mini window: double-tap toggle reliability fixes, focus behavior fixes, and the keybind now routes through the radial chat action.",
      "Display sidebar tab polish and an explicit '+' picker.",
      "Store tabs are centered over the visible area and no longer lag during resize.",
      "Magic-link polling stays alive after you close the auth dialog, so the link still completes sign-in.",
      "Display font now used for the startup branding.",
      "Pages no longer flash errors during sign-in transitions.",
      "Many launcher fixes (Windows process control & tray icon, Intel macOS install lockfile, dock visibility, uninstall retry, Tauri plugin pinning).",
      "Stella cleanly tears down child processes on quit.",
    ],
  },
  {
    date: "2026-04-28",
    title: "v0.0.66 – v0.0.69",
    tags: ["New", "Polish"],
    highlights: [
      "New setting to keep Stella awake so background work isn't interrupted.",
      "New sound-notification setting, plus an anonymous feedback prompt that can show up once a day.",
      "Deleted items now appear in a trash view inside the side panel.",
    ],
    more: [
      "Onboarding got a big polish pass: snappier transitions, friendlier copy, clearer steps.",
      "Store: navigation redesign and a confirmation step before adding new connectors.",
      "Onboarding now skips the macOS permissions step on Windows and Linux.",
      "Lots of fixes: radial overlay stays on the active macOS Space, Connect dialog layering, inline questions, and visuals while Stella updates herself.",
      { text: "Stella for iPhone began its journey with the very first commit on this day.", product: "Mobile" },
    ],
  },
  {
    date: "2026-04-27",
    title: "v0.0.61 – v0.0.65",
    tags: ["New"],
    highlights: [
      "Voice and dictation are now part of the onboarding tour.",
      "Chrome extension install step added to onboarding.",
      "Stella's sidebar got a (briefly) playable 3D Snake game.",
      "Country-code dropdown for the Text Stella phone setup.",
    ],
    more: [
      "Better screen-recording permission detection on macOS, plus a per-permission reset.",
      "Spinner now shows while uninstalling Stella, and the launcher checks for updates without blocking.",
      "Smoother Store publishing review flow.",
    ],
  },
  {
    date: "2026-04-26",
    title: "v0.0.60",
    tags: ["New", "Windows"],
    highlights: [
      "Stella Connect: connect external services to Stella.",
      "Computer-use comes to Windows: Stella can now click and type on your screen on Windows machines.",
      "New \"+\" menu in the chat composer to attach files, capture your screen, or grab recents.",
      "Markdown and developer-file previews in the side panel.",
      "Shortcuts settings tab.",
      "Cloud backups are now part of the paid plan.",
    ],
    more: [
      "Removed the Git Bash dependency on Windows.",
      "Onboarding shows a capabilities walkthrough, and capture chips have a unified look.",
    ],
  },
  {
    date: "2026-04-25",
    title: "v0.0.58 – v0.0.59",
    tags: ["New"],
    highlights: [
      "Local Parakeet dictation: fast, private, runs on your device.",
      "Controls for connecting your own AI accounts.",
      "Top-bar chat sidebar toggle and a unified scroll between sidebar chat and full chat.",
      "Stella notifies you when a long-running agent finishes its work.",
    ],
    more: [
      "Long chats are now much faster (stable rows + virtualization).",
      "Onboarding: faster fog, snappier disclosure cascade, friendlier hit targets.",
    ],
  },
  {
    date: "2026-04-24",
    title: "v0.0.57",
    tags: ["New", "Polish"],
    highlights: [
      "File-artifact previews in the display sidebar (Codex-style chrome).",
      "Stella now detects files created by outside apps: they show up automatically.",
    ],
    more: [
      "Transparent topbar in the desktop shell.",
      "Mini window: smoother chrome, wider composer, lazier voice startup.",
      "Chat scroll holds its position when you resize the layout.",
    ],
  },
  {
    date: "2026-04-23",
    title: "v0.0.57",
    tags: ["New", "Polish"],
    highlights: [
      "New \"Ask Stella\" pill that appears above text you select: works in Stella and across other apps.",
      "Display panel is now resizable and can expand to fill the window, even taking over the mini window.",
      "Radial dial restored, replacing the cmd+right-click native menu.",
      "New Inworld dictation option in the composer.",
      "Configurable OS-wide dictation.",
      "New Ideas tab on the display sidebar plus a smoother sidebar slide.",
    ],
    more: [
      "Web search wired to Exa for better results.",
      "Time-of-day greetings on the home screen with the occasional fun variant.",
      "Save and copy actions on the display sidebar.",
    ],
  },
  {
    date: "2026-04-22",
    title: "v0.0.57",
    tags: ["New"],
    highlights: [
      "Agents can now ask you a question inline in chat (askQuestion).",
      "Live Memory dialog and a customizable creature face: toggle eyes and mouth.",
      "Twitch emotes render in chat.",
      "Double-tap Option to summon the mini window.",
    ],
    more: [
      "Big computer-use reliability pass: clicks now actually deliver to backgrounded apps, with overlay continuity fixed.",
      "Show more / show less for long user messages.",
      "Settings and Theme moved to the sidebar title bar.",
      "Backend protections now cover every public entry point.",
    ],
  },
  {
    date: "2026-04-21",
    title: "v0.0.57",
    tags: ["New"],
    highlights: [
      "Auto-display generated images in the display sidebar.",
      "Live Memory phase added to onboarding (with sign-in resume).",
      "New \"Cozy\" theme.",
    ],
    more: [
      "Sidebar app discovery became more reliable.",
      "Onboarding mocks now mirror the real Stella surface.",
    ],
  },
  {
    date: "2026-04-20",
    title: "v0.0.53 – v0.0.56",
    tags: ["Under the hood"],
    more: [
      "Major internal reliability upgrade for how agents run.",
      "Stella's instructions were reorganized for clearer behavior.",
      "Launcher reliability: macOS screen-permission build, Windows registry args, fewer first-run dependencies.",
    ],
  },
  {
    date: "2026-04-19",
    title: "v0.0.53",
    tags: ["New"],
    highlights: [
      "Display sidebar now renders Word, Excel, PowerPoint, PDF, and HTML files.",
    ],
  },
  {
    date: "2026-04-18",
    title: "v0.0.53",
    tags: ["New"],
    highlights: [
      "Suggestion chips above the full chat composer.",
      "Categories overlay back on home.",
      "New macOS native session service powering computer-use, with overlay motion aligned to action timing.",
    ],
  },
  {
    date: "2026-04-17",
    title: "v0.0.53",
    tags: ["New"],
    highlights: [
      "Cmd+right-click context menu replaces the radial gesture overlay.",
      "Action overlay with a breathing lens and software cursor when Stella controls your computer.",
    ],
    more: [
      "Onboarding creation mock rebuilt with section-transformation pills.",
    ],
  },
  {
    date: "2026-04-16",
    title: "v0.0.53",
    tags: ["New"],
    highlights: [
      "macOS desktop automation engine with auto-attached screenshots.",
      "The active-window screenshot is automatically attached to your message as an image.",
      "Display sidebar can be opened from the right-click menu in chat.",
    ],
    more: [
      "Range-based thread compaction for long chats.",
    ],
  },
  {
    date: "2026-04-15",
    title: "v0.0.53",
    highlights: [
      "Stella can write and edit files more directly.",
    ],
    more: [
      "Onboarding reveals theme options in steps.",
      "Refreshed emote bundle.",
      "Pause self-mod hot reload while shell or code-mode writes are happening (less flicker).",
    ],
  },
  {
    date: "2026-04-14",
    title: "v0.0.53",
    tags: ["New"],
    highlights: [
      "Stella shows short thinking summaries while she works, so you can see what she's doing.",
      "Twitch emotes render in Stella's messages.",
    ],
    more: [
      "Stella's live replies got internal cleanup.",
    ],
  },
  {
    date: "2026-04-13",
    title: "v0.0.53",
    more: [
      "Smoother live replies, especially after resuming hidden work.",
      "Exponential backoff retry for OpenAI completions.",
      "Reasoning is preserved across Stella completions.",
    ],
  },
  {
    date: "2026-04-12",
    title: "v0.0.53",
    tags: ["New"],
    highlights: [
      "New deeper coding mode for technical tasks.",
    ],
    more: [
      "Wake-word pipeline removed for now (Stella moved away from always-listening). \"Hey Stella\" came back in a later release, off by default.",
      "Bundled Stella browser binary refreshed.",
      "Chat now pages by visible messages for performance.",
    ],
  },
  {
    date: "2026-04-11",
    title: "v0.0.43 – v0.0.52",
    tags: ["New", "Polish"],
    highlights: [
      "Radial dial redesign: the \"Full\" wedge becomes \"Add\", and chat persists across workspaces.",
      "Display overlay replaced with a sidebar on the home page.",
    ],
    more: [
      "Launcher reliability fixes for macOS permission flows (TCC prompts, mic, etc.).",
      "Launcher hides its window when desktop starts and restores it on exit.",
    ],
  },
  {
    date: "2026-04-10",
    title: "v0.0.34 – v0.0.42",
    tags: ["New", "Polish"],
    highlights: [
      "ChatGPT-style turn-anchored scrolling in chat.",
      "macOS screen and microphone permission onboarding screen.",
      "Helper-agent progress now shows up in chat.",
      "In-app permission recovery flows.",
    ],
    more: [
      "Stella branding on launcher icons and release artifacts.",
      "Many launcher and CI improvements (Windows/macOS).",
    ],
  },
  {
    date: "2026-04-09",
    title: "v0.0.34",
    tags: ["New"],
    highlights: [
      "Mini chat split into its own dedicated window.",
      "Vision-based window content capture with column detection.",
    ],
  },
  {
    date: "2026-04-08",
    title: "v0.0.33",
    tags: ["New"],
    highlights: [
      "Cloud backups, with settings integration.",
      "Self-mod history is now auto-tracked.",
    ],
    more: [
      "Faster data storage.",
      "Refreshed Stella brand assets across desktop, launcher, and mobile.",
      "Mobile privacy paperwork added for iOS.",
    ],
  },
  {
    date: "2026-04-07",
    title: "v0.0.27 – v0.0.32",
    tags: ["New", "Mobile"],
    highlights: [
      "Mobile app: dark mode, 17 themes, haptics, voice input, and push notifications.",
      "Voice \"look at screen\": Stella can highlight things in real time.",
      "Voice screen viewing and guidance overlays improved.",
      "Compact mode replaces the overlay mini shell.",
      "Suggestion chips in chat with shared screenshot preview.",
      "New Claude Code option for coding work.",
    ],
    more: [
      "One-time welcome dialog after onboarding.",
    ],
  },
  {
    date: "2026-04-06",
    title: "v0.0.24 – v0.0.26",
    tags: ["New"],
    highlights: [
      "Inline previews for Word, Excel, and PowerPoint files.",
      "Stella Office is now vendored into Stella.",
    ],
    more: [
      "Connect dialog redesigned, and the Text Stella flow reversed for clarity.",
      "Permissions onboarding screen on macOS, plus a fix for relaunching from the DMG.",
      "Magic-link sign-in fix on mobile.",
    ],
  },
  {
    date: "2026-04-05",
    title: "v0.0.23",
    tags: ["New"],
    highlights: [
      "Home merged into chat, with a shifting gradient on the mini shell.",
      "Radial dial reworked to four wedges with opt-in window context.",
      "New \"View messages\" button on home when you have chat history.",
    ],
    more: [
      "File-system-based skill environment replaces LoadTools/ActivateSkill.",
      "Cloud device sync now requires a real (non-anonymous) account.",
    ],
  },
  {
    date: "2026-04-04",
    title: "v0.0.23",
    tags: ["Polish"],
    more: [
      "Onboarding UX polish: better button visibility, top-down layout, gradient settings fixes.",
      "Live task status while Stella is thinking.",
      "Faster chat transcript persistence (append-only JSONL).",
      "Restored the blob gradient theme and frosted shell chrome.",
      "Overlay stays on the active macOS Space.",
    ],
  },
  {
    date: "2026-04-03",
    title: "v0.0.18 – v0.0.22",
    tags: ["New"],
    highlights: [
      "Right-click chat sidebar replaces the floating orb and context menu.",
      "Programmatic send opens the sidebar chat directly.",
    ],
    more: [
      "Launcher auto-closes once Stella is confirmed running.",
      "Window controls moved into the sidebar header.",
      "Onboarding can complete without the canvas morph handoff.",
    ],
  },
  {
    date: "2026-04-02",
    title: "v0.0.12 – v0.0.17",
    tags: ["New", "macOS"],
    highlights: [
      "Custom DMG installer with a mesh-gradient background and icon layout.",
      "Stella requests all macOS permissions upfront, with start/stop launcher controls.",
      "A simpler main-agent setup that can load extra abilities as needed.",
    ],
    more: [
      "Stella branding for desktop app icons.",
    ],
  },
  {
    date: "2026-04-01",
    title: "v0.0.12",
    more: [
      "Smoother floating chat indicator (prewarmed animation).",
      "Frame-rate-independent Stella animation using real delta time.",
      "Overlay origin now syncs from actual window bounds on macOS.",
    ],
  },
  {
    date: "2026-03-30",
    title: "v0.0.10 – v0.0.11",
    tags: ["New"],
    highlights: [
      "Multi-desktop per account: device-scoped registration, bridge, and phone pairing.",
    ],
    more: [
      "Daily cron to purge stale anonymous user data.",
      "Older connection plumbing removed from the desktop app and replaced by Connect integrations.",
    ],
  },
  {
    date: "2026-03-28",
    title: "v0.0.8 – v0.0.9",
    tags: ["New", "Mobile"],
    highlights: [
      "Phone pairing.",
      "Mobile: offline chat persistence, image support, and friendlier errors.",
      "New Home surface, with thread context that persists across runs.",
    ],
    more: [
      "macOS code signing and notarization for the launcher.",
      "Cloud data is purged on account delete.",
    ],
  },
  {
    date: "2026-03-26",
    title: "v0.0.6 – v0.0.7",
    tags: ["New"],
    highlights: [
      "Linq remote-turn execution: Stella routes messages to your desktop and falls back to an offline responder.",
    ],
    more: [
      "Polling-based magic-link auth, deep-link protocol fix, and migration to cloud.stella.sh.",
      "Smoother first-message replies.",
      "Region capture fixes.",
      "Message timestamps reformatted as system reminders, with timezone correctness and 10-min dedup.",
    ],
  },
  {
    date: "2026-03-25",
    title: "v0.0.3 – v0.0.5",
    tags: ["New"],
    highlights: [
      "Music generation upgraded.",
      "Home Canvas: LLM generation pipeline, selectable guide, music bar.",
    ],
    more: [
      "Improved wake-word handoff and voice echo gating.",
      "Auth callbacks now route through stella.sh.",
    ],
  },
  {
    date: "2026-03-24",
    title: "v0.0.2",
    tags: ["New"],
    highlights: [
      "New voice model.",
      "macOS native build of the Stella browser.",
    ],
    more: [
      "Mobile: refreshed chat, desktop bridge, and account screens.",
      "Simpler MorphTransition shader (less heavy on GPU).",
    ],
  },
  {
    date: "2026-03-23",
    title: "v0.0.2",
    tags: ["New"],
    highlights: [
      "New Media Studio app.",
      "Personalized Home Canvas replaces the home dashboard.",
      "Notification panel on the floating orb.",
      "New display overlay for showing generated files and results.",
    ],
    more: [
      "Dark-mode gradient banding fixed (oklch interpolation + dithering).",
      "Cormorant Garamond added as a display font.",
    ],
  },
  {
    date: "2026-03-22",
    title: "v0.0.2",
    tags: ["New"],
    highlights: [
      "Drag-and-drop file attachments across all three composers.",
      "New Pearl and Noir themes.",
      "Terms of Service, Privacy Policy, and in-app legal notices.",
    ],
    more: [
      "Lightweight CSS radial gradients replace the heavier blob gradient (faster, cleaner).",
      "Open / close animation for the mini shell.",
    ],
  },
  {
    date: "2026-03-21",
    title: "v0.0.2",
    tags: ["Under the hood"],
    more: [
      "Stella's agent work now runs in a separate process for better stability.",
      "Chat UI: thinking row, shimmer, message typography refresh.",
    ],
  },
  {
    date: "2026-03-20",
    title: "v0.0.2",
    highlights: [
      "First version of Stella's developer tools.",
    ],
    more: [
      "Backend migrated off the AI SDK.",
      "Faster boot.",
    ],
  },
  {
    date: "2026-03-19",
    title: "v0.0.2",
    more: [
      "Switched to Manrope as the default font.",
      "Mobile bridge wired up.",
    ],
  },
  {
    date: "2026-03-18",
    title: "v0.0.1",
    tags: ["New", "Mobile"],
    highlights: [
      "Mobile app initial commit.",
    ],
    more: [
      "Onboarding: Next/Previous step controls, animation and layout polish.",
      "Cross-platform launcher CI workflow (Windows + macOS).",
    ],
  },
  {
    date: "2026-03-17",
    era: "Pre-release",
    tags: ["Under the hood"],
    highlights: [
      "Desktop, mobile, cloud, and launcher code were brought together into one project.",
      "Ultra tier added to billing.",
    ],
    more: [
      "Discovery page generation fix.",
    ],
  },
  {
    date: "2026-03-16",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "Plans now get the right managed models automatically.",
      "Realtime transcription.",
      "Friend v1: first cut of the social layer.",
    ],
    more: [
      "Realtime voice usage now reported for billing.",
    ],
  },
  {
    date: "2026-03-15",
    era: "Pre-release",
    highlights: [
      "Launcher's first commit.",
    ],
    more: [
      "Large internal cleanup for how Stella routes work.",
      "Self-mod morph is now readiness-driven (less flash).",
    ],
  },
  {
    date: "2026-03-14",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "Multiplayer skill (game).",
      "Scheduling support.",
    ],
    more: [
      "Bundled Stella defaults moved into resources.",
    ],
  },
  {
    date: "2026-03-13",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "Blueprint-based Store self-mod flow (v1).",
      "Stella browser ported to native Rust.",
    ],
    more: [
      "Voice: hard VAD gate, adaptive noise floor, echo handling on speakers.",
      "Stripe billing fixes.",
      "Floating orb, chat panel, and input bar now scale with viewport.",
    ],
  },
  {
    date: "2026-03-12",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "Floating orb v1 chat.",
      "Self-mod and General agent split with concurrency support.",
    ],
    more: [
      "Header items moved to the sidebar.",
    ],
  },
  {
    date: "2026-03-11",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "New wake-word model (fp16) and voice handoff.",
      "Stella's own model endpoints became the desktop default.",
    ],
    more: [
      "Clearer \"connected account\" vs \"logged in\" semantics.",
    ],
  },
  {
    date: "2026-03-10",
    era: "Pre-release",
    highlights: [
      "You can now keep messaging while a task runs in the background.",
    ],
    more: [
      "Backend route consolidation and SQL improvements.",
    ],
  },
  {
    date: "2026-03-09",
    era: "Pre-release",
    highlights: [
      "Audio ducking: music and other sounds dim while Stella speaks.",
    ],
    more: [
      "Unified renderer mic across wake word and voice.",
      "Many small reliability fixes (chat re-renders, double-cache charges, capture leaks, web search failures).",
    ],
  },
  {
    date: "2026-03-08",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "Extension system: Stella can discover new abilities, model options, and prompts.",
      "Native text selection inside Stella.",
      "New \"auto\" radial dial feature.",
      "Search canvas (and the news side trimmed down).",
    ],
    more: [
      "Faster web search and HTML rendering.",
    ],
  },
  {
    date: "2026-03-07",
    era: "Pre-release",
    tags: ["New"],
    highlights: [
      "Synthesis onboarding flow.",
      "Dashboard display and news rendering.",
      "Web search and news generation support added.",
    ],
    more: [
      "Bootstrap quiet window delayed by 2.5s for smoother launch.",
    ],
  },
  {
    date: "2026-03-06",
    era: "Pre-release",
    more: [
      "Editing fixes and local scheduling improvements.",
      "Home view and music adjustments.",
    ],
  },
  {
    date: "2026-03-05",
    from: "2026-03-01",
    era: "Pre-release",
    more: [
      "Ongoing polish and internal cleanup.",
      "Search canvas iteration, animation polish on live reply pills, dashboard fixes.",
    ],
  },
  {
    date: "2026-02",
    era: "Foundation",
    tags: ["Foundation"],
    highlights: [
      "Stella renamed and reorganized around agents, helper agents, actions, and skills.",
      "Discovery rewrite: selectable categories, signal collection, and seeded ephemeral memories.",
      "App Store / blueprints groundwork: first cut of how Stella publishes apps.",
      "Connect dialog initial setup; opens links in your browser instead of a tiny Electron window.",
      "Slack, Teams, Signal, Telegram, and Discord channel work.",
      "Multi-monitor and Windows native window-title detection.",
      "Scheduled-task support, health checks, and better interrupt / queue controls.",
    ],
    more: [
      "Better Auth integration and hardened secrets handling.",
      "Drag-friendly mini shell, radial dial polish, and many capture/dial flicker fixes.",
    ],
  },
  {
    date: "2026-01",
    era: "Genesis",
    tags: ["Genesis"],
    highlights: [
      "First commits: shadcn UI scaffolding and the floating Stella surface.",
      "Initial agent, helper-agent, actions, and skills setup.",
      "Working indicator, live replies, conversation history, and thinking UI.",
      "Markdown colors, grain/noise/blur theming, and the original radial menu theme.",
      "First pass at memory search and cloud data structure.",
      "Wake-up of the discovery + onboarding flow.",
    ],
  },];
