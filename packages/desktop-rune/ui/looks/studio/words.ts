/** Studio's own words. English is complete; each other locale gives what it translates. */
export type Words = {
  tasks: string;
  nothingRunning: string;
  noFiles: string;
  nothingScheduled: string;
  collapse: string;
  expand: string;
  resize: string;
  toggleRail: string;
};

const w = (tasks: string, nothingRunning: string, noFiles: string, nothingScheduled: string, collapse: string, expand: string, resize: string, toggleRail: string): Words => ({
  tasks,
  nothingRunning,
  noFiles,
  nothingScheduled,
  collapse,
  expand,
  resize,
  toggleRail,
});

export const WORDS: { en: Words } & Record<string, Words> = {
  en: w("Tasks", "Nothing running", "No files yet", "Nothing scheduled", "Collapse sidebar", "Expand sidebar", "Resize sidebar", "Toggle sidebar"),
  ar: w("المهام", "لا شيء قيد التشغيل", "لا توجد ملفات بعد", "لا شيء مجدول", "طيّ الشريط الجانبي", "توسيع الشريط الجانبي", "تغيير حجم الشريط الجانبي", "إظهار أو إخفاء الشريط الجانبي"),
  cs: w("Úkoly", "Nic neběží", "Zatím žádné soubory", "Nic naplánováno", "Sbalit postranní panel", "Rozbalit postranní panel", "Změnit šířku postranního panelu", "Přepnout postranní panel"),
  da: w("Opgaver", "Intet kører", "Ingen filer endnu", "Intet planlagt", "Skjul sidepanel", "Udvid sidepanel", "Tilpas sidepanelets bredde", "Slå sidepanel til/fra"),
  de: w("Aufgaben", "Nichts läuft", "Noch keine Dateien", "Nichts geplant", "Seitenleiste einklappen", "Seitenleiste ausklappen", "Breite der Seitenleiste ändern", "Seitenleiste ein-/ausblenden"),
  el: w("Εργασίες", "Τίποτα σε εξέλιξη", "Κανένα αρχείο ακόμη", "Τίποτα προγραμματισμένο", "Σύμπτυξη πλαϊνής στήλης", "Ανάπτυξη πλαϊνής στήλης", "Αλλαγή πλάτους πλαϊνής στήλης", "Εναλλαγή πλαϊνής στήλης"),
  es: w("Tareas", "Nada en curso", "Aún no hay archivos", "Nada programado", "Contraer barra lateral", "Expandir barra lateral", "Cambiar ancho de la barra lateral", "Mostrar u ocultar barra lateral"),
  fi: w("Tehtävät", "Ei käynnissä olevia", "Ei vielä tiedostoja", "Ei ajastettuja", "Pienennä sivupalkki", "Laajenna sivupalkki", "Muuta sivupalkin leveyttä", "Näytä tai piilota sivupalkki"),
  fr: w("Tâches", "Rien en cours", "Aucun fichier pour l’instant", "Rien de planifié", "Réduire la barre latérale", "Développer la barre latérale", "Redimensionner la barre latérale", "Afficher ou masquer la barre latérale"),
  he: w("משימות", "אין משימות פעילות", "אין עדיין קבצים", "אין דבר מתוזמן", "כיווץ סרגל הצד", "הרחבת סרגל הצד", "שינוי רוחב סרגל הצד", "הצגה או הסתרה של סרגל הצד"),
  hi: w("कार्य", "कुछ नहीं चल रहा", "अभी कोई फ़ाइल नहीं", "कुछ शेड्यूल नहीं", "साइडबार छोटा करें", "साइडबार बड़ा करें", "साइडबार की चौड़ाई बदलें", "साइडबार दिखाएँ या छिपाएँ"),
  hu: w("Feladatok", "Semmi sem fut", "Még nincsenek fájlok", "Nincs ütemezve semmi", "Oldalsáv összecsukása", "Oldalsáv kibontása", "Oldalsáv átméretezése", "Oldalsáv be- és kikapcsolása"),
  id: w("Tugas", "Tidak ada yang berjalan", "Belum ada file", "Tidak ada yang dijadwalkan", "Ciutkan bilah sisi", "Luaskan bilah sisi", "Ubah lebar bilah sisi", "Tampilkan atau sembunyikan bilah sisi"),
  it: w("Attività", "Niente in corso", "Ancora nessun file", "Niente in programma", "Comprimi barra laterale", "Espandi barra laterale", "Ridimensiona barra laterale", "Mostra o nascondi barra laterale"),
  ja: w("タスク", "実行中のタスクはありません", "ファイルはまだありません", "予定はありません", "サイドバーを折りたたむ", "サイドバーを広げる", "サイドバーの幅を変更", "サイドバーの表示を切り替え"),
  ko: w("작업", "실행 중인 작업 없음", "아직 파일 없음", "예약된 항목 없음", "사이드바 접기", "사이드바 펼치기", "사이드바 너비 조절", "사이드바 표시 전환"),
  nb: w("Oppgaver", "Ingenting kjører", "Ingen filer ennå", "Ingenting planlagt", "Skjul sidepanel", "Utvid sidepanel", "Endre bredden på sidepanelet", "Vis eller skjul sidepanel"),
  nl: w("Taken", "Er loopt niets", "Nog geen bestanden", "Niets gepland", "Zijbalk inklappen", "Zijbalk uitklappen", "Breedte van zijbalk aanpassen", "Zijbalk tonen of verbergen"),
  pl: w("Zadania", "Nic nie jest uruchomione", "Brak plików", "Nic nie zaplanowano", "Zwiń pasek boczny", "Rozwiń pasek boczny", "Zmień szerokość paska bocznego", "Pokaż lub ukryj pasek boczny"),
  pt: w("Tarefas", "Nada em andamento", "Ainda não há arquivos", "Nada agendado", "Recolher barra lateral", "Expandir barra lateral", "Redimensionar barra lateral", "Mostrar ou ocultar barra lateral"),
  ro: w("Sarcini", "Nimic în desfășurare", "Încă niciun fișier", "Nimic programat", "Restrânge bara laterală", "Extinde bara laterală", "Redimensionează bara laterală", "Afișează sau ascunde bara laterală"),
  ru: w("Задачи", "Ничего не выполняется", "Файлов пока нет", "Ничего не запланировано", "Свернуть боковую панель", "Развернуть боковую панель", "Изменить ширину боковой панели", "Показать или скрыть боковую панель"),
  sv: w("Uppgifter", "Inget körs", "Inga filer än", "Inget schemalagt", "Fäll ihop sidofältet", "Fäll ut sidofältet", "Ändra sidofältets bredd", "Visa eller dölj sidofältet"),
  th: w("งาน", "ไม่มีงานที่กำลังทำ", "ยังไม่มีไฟล์", "ไม่มีรายการที่ตั้งเวลาไว้", "ย่อแถบด้านข้าง", "ขยายแถบด้านข้าง", "ปรับความกว้างแถบด้านข้าง", "แสดงหรือซ่อนแถบด้านข้าง"),
  tr: w("Görevler", "Çalışan görev yok", "Henüz dosya yok", "Zamanlanmış bir şey yok", "Kenar çubuğunu daralt", "Kenar çubuğunu genişlet", "Kenar çubuğu genişliğini değiştir", "Kenar çubuğunu göster veya gizle"),
  vi: w("Tác vụ", "Không có gì đang chạy", "Chưa có tệp nào", "Chưa có lịch nào", "Thu gọn thanh bên", "Mở rộng thanh bên", "Đổi độ rộng thanh bên", "Hiện hoặc ẩn thanh bên"),
  "zh-Hans": w("任务", "没有正在运行的任务", "还没有文件", "没有日程", "收起边栏", "展开边栏", "调整边栏宽度", "显示或隐藏边栏"),
  "zh-Hant": w("工作", "沒有執行中的工作", "還沒有檔案", "沒有排程", "收合側邊欄", "展開側邊欄", "調整側邊欄寬度", "顯示或隱藏側邊欄"),
};
