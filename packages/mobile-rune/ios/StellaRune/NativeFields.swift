import UIKit
import UniformTypeIdentifiers

/// Stella's text fields on iOS are UIKit's own: a `UITextView` (multi-line, the composer) or a
/// `UITextField` (single-line, so AutoFill and secure entry work), placed over the box Rune
/// lays out and paints for the `<input>` element. Rune draws the box (fill, border, glass); the
/// text, caret, selection handles, loupe, autocorrect, dictation, IME and the space-bar
/// trackpad are UIKit's. Engine messages: field / place / hideField / fieldGone / setText /
/// select / focusField / blurField (engine/src/mobile/native.rs).
final class NativeFields: NSObject, UITextViewDelegate, UITextFieldDelegate {
  static let shared = NativeFields()

  weak var container: UIView?
  /// When a finger last lifted. The keyboard comes up only for what the person just did: a
  /// focus request (the desktop UI focuses its composer whenever a conversation opens) without a
  /// tap just before it leaves the keyboard down, as iOS apps do on launch.
  var lastTouchEnd: CFTimeInterval = 0

  private final class Field {
    let n: UInt32
    var view: UIView
    var look: [String: Any] = [:]
    var placeholder = UILabel()
    var lastHeight: CGFloat = -1
    /// The text's scroll offset as last reported, which Rune's stand-in for the field follows.
    var lastScroll: CGFloat = 0
    var lastEmittedSelection: NSRange?
    /// The text as last reported or set: a caret move with other text in the view belongs to an
    /// edit whose `input` (which carries the caret) is on its way.
    var reportedText: String?
    /// The text style its text was last restyled with (`configure`).
    var styled: String?
    /// The keyboard its look asked for last (`keyboard(_:multiline:)`).
    var keyboard: Keyboard?
    /// What its height was last measured for: text, width, line height, font size, tracking.
    var measured: (String, CGFloat, CGFloat, CGFloat, CGFloat)?
    var applying = false
    init(n: UInt32, view: UIView) { self.n = n; self.view = view }
    var textView: UITextView? { view as? UITextView }
    var textField: UITextField? { view as? UITextField }
    var text: String {
      get { textView?.text ?? textField?.text ?? "" }
      set { if let tv = textView { tv.text = newValue } else { textField?.text = newValue } }
    }
  }

  private var fields: [UInt32: Field] = [:]
  /// Whether one of the fields is being edited (has the keyboard).
  var editing: Bool { fields.values.contains { $0.view.isFirstResponder } }
  /// The focused field's bottom edge (points), as placed for the frame being drawn.
  var focusedBottom: CGFloat? { fields.values.first { $0.view.isFirstResponder }?.view.frame.maxY }
  private var byView: [ObjectIdentifier: UInt32] = [:]

  /// Every field goes, keyboard and all: the JS that placed them is being started again.
  func removeAll() {
    for f in fields.values {
      if f.view.isFirstResponder { f.view.resignFirstResponder() }
      f.view.removeFromSuperview()
    }
    fields.removeAll()
    byView.removeAll()
  }

  /// The view showing field `n`, if any.
  func view(_ n: UInt32) -> UIView? { fields[n]?.view }

  func handle(_ m: [String: Any]) {
    guard let t = m["t"] as? String else { return }
    let n = (m["n"] as? NSNumber)?.uint32Value ?? 0
    switch t {
    case "field": configure(n, m)
    case "place":
      guard let f = fields[n], let r = m["rect"] as? [NSNumber], r.count == 4 else { return }
      let frame = CGRect(x: CGFloat(r[0].doubleValue), y: CGFloat(r[1].doubleValue), width: CGFloat(r[2].doubleValue), height: CGFloat(r[3].doubleValue))
      if f.view.frame != frame {
        let rewraps = abs(f.view.frame.width - frame.width) > 0.5
        // Exactly where this frame drew the box, with no implicit animation of its own (a place
        // can land inside the keyboard's animation block).
        UIView.performWithoutAnimation {
          f.view.frame = frame
          layoutPlaceholder(f)
          if let tv = f.textView { settleOffset(tv) }
        }
        // A new width rewraps the text (a control coming or going beside the field): its box
        // follows the lines it takes now, not the ones it took at the old width.
        if rewraps { reportHeight(f) }
      }
      f.view.isHidden = false
    case "hideField":
      // Covered by something Rune draws (a page, a drawer, a dialog): out of sight, and done editing.
      guard let f = fields[n] else { return }
      if f.view.isFirstResponder { f.view.resignFirstResponder() }
      f.view.isHidden = true
    case "fieldGone":
      if let f = fields.removeValue(forKey: n) {
        byView.removeValue(forKey: ObjectIdentifier(f.view))
        f.view.removeFromSuperview()
      }
    case "setText":
      guard let f = fields[n] else { return }
      let v = m["value"] as? String ?? ""
      if f.text != v {
        f.applying = true
        f.text = v
        f.applying = false
        f.reportedText = v
        // Set as plain text: the next look restyles it.
        f.styled = nil
        f.lastEmittedSelection = nil
        refreshPlaceholder(f)
        reportHeight(f)
      }
    case "select":
      guard let f = fields[n] else { return }
      f.lastEmittedSelection = nil
      let a = (m["start"] as? NSNumber)?.intValue ?? 0
      let b = (m["end"] as? NSNumber)?.intValue ?? a
      select(f, a, b)
    case "focusField":
      guard let f = fields[n], CACurrentMediaTime() - lastTouchEnd < 1.5 else { return }
      f.view.becomeFirstResponder()
    case "blurField":
      container?.endEditing(true)
    default: break
    }
  }

  /// The focused field's top in `v` (the composer's text while the keyboard is up for it).
  func focusedTop(in v: UIView) -> CGFloat? {
    guard let f = fields.values.first(where: { $0.view.isFirstResponder }) else { return nil }
    return f.view.convert(f.view.bounds, to: v).minY
  }

  func tapOutside(at p: CGPoint) {
    container?.endEditing(true)
  }

  // MARK: configuration

  private func color(_ v: Any?) -> UIColor? {
    guard var s = v as? String else { return nil }
    if s.hasPrefix("#") { s.removeFirst() }
    var n: UInt64 = 0
    guard Scanner(string: s).scanHexInt64(&n) else { return nil }
    switch s.count {
    case 6: return UIColor(red: CGFloat((n >> 16) & 0xff) / 255, green: CGFloat((n >> 8) & 0xff) / 255, blue: CGFloat(n & 0xff) / 255, alpha: 1)
    case 8: return UIColor(red: CGFloat((n >> 24) & 0xff) / 255, green: CGFloat((n >> 16) & 0xff) / 255, blue: CGFloat((n >> 8) & 0xff) / 255, alpha: CGFloat(n & 0xff) / 255)
    default: return nil
    }
  }

  private func font(_ m: [String: Any]) -> UIFont {
    let size = CGFloat((m["size"] as? NSNumber)?.doubleValue ?? 16)
    let w = (m["weight"] as? NSNumber)?.doubleValue ?? 400
    let weight: UIFont.Weight = w >= 700 ? .bold : w >= 600 ? .semibold : w >= 500 ? .medium : .regular
    if let fam = (m["family"] as? String) ?? AppFonts.sans, let f = AppFonts.font(family: fam, size: size, weight: w) {
      return f
    }
    return .systemFont(ofSize: size, weight: weight)
  }

  /// What a field's on-screen keyboard is: its keys, capitals, corrections, spelling marks and what it offers to fill.
  fileprivate struct Keyboard: Equatable {
    var type: UIKeyboardType = .default
    var caps: UITextAutocapitalizationType = .sentences
    var correct: UITextAutocorrectionType = .default
    var spell: UITextSpellCheckingType = .default
    var content: UITextContentType?
  }

  /// The keyboard a field asks for with HTML's `inputmode`, `autocapitalize`, `autocorrect`, `autocomplete` and
  /// `spellcheck` (as Rune's `UITextInputTraits` mapping for its own fields); a one-line field that names no
  /// `inputmode` or `autocomplete` has its keys guessed from its id, label and placeholder.
  private func keyboard(_ m: [String: Any], multiline: Bool, secure: Bool) -> Keyboard {
    var k = Keyboard()
    if secure {
      k.caps = .none
      k.correct = .no
      k.spell = .no
      k.content = .password
    }
    let has = { (key: String) in m[key] != nil && !(m[key] is NSNull) }
    // The name only guesses the keys and what to fill, and only when the field names neither.
    if !has("inputMode") && !has("autofill") && !multiline && !secure {
      let hint = "\(m["id"] as? String ?? "") \(m["label"] as? String ?? "") \(m["placeholder"] as? String ?? "")".lowercased()
      if hint.contains("email") || hint.contains("@") {
        k = Keyboard(type: .emailAddress, caps: .none, correct: .no, spell: .default, content: .emailAddress)
      } else if hint.contains("pairing") {
        // A computer's pairing code: letters and digits, typed as shown (`K7M-49PX`).
        k = Keyboard(type: .asciiCapable, caps: .allCharacters, correct: .no, spell: .no, content: nil)
      } else if hint.contains("code") {
        k = Keyboard(type: .numberPad, caps: .sentences, correct: .default, spell: .default, content: .oneTimeCode)
      }
    }
    // Addresses, numbers and codes aren't prose: no capitals, corrections or spelling marks unless asked.
    let notProse = { (type: UIKeyboardType) in
      k.type = type
      k.caps = .none
      k.correct = .no
      k.spell = .no
    }
    switch m["inputMode"] as? String {
    case "email": notProse(.emailAddress)
    case "url": notProse(.URL)
    case "search": k.caps = .none
    case "numeric": notProse(.numberPad)
    case "decimal": notProse(.decimalPad)
    case "tel": notProse(.phonePad)
    default: break
    }
    if !secure {
      switch m["autocapitalize"] as? String {
      case "none": k.caps = .none
      case "words": k.caps = .words
      case "sentences": k.caps = .sentences
      case "characters": k.caps = .allCharacters
      default: break
      }
      if let on = m["autocorrect"] as? Bool {
        k.correct = on ? .yes : .no
      }
      if let on = m["spellcheck"] as? Bool {
        k.spell = on ? .yes : .no
        if !on && !has("autocorrect") { k.correct = .no }
      }
    }
    switch m["autofill"] as? String {
    case "off": k.content = nil
    case "username": k.content = .username
    case "email": k.content = .emailAddress
    case "current-password": k.content = .password
    case "new-password": k.content = .newPassword
    case "one-time-code": k.content = .oneTimeCode
    case "name": k.content = .name
    case "given-name": k.content = .givenName
    case "family-name": k.content = .familyName
    case "organization": k.content = .organizationName
    case "tel": k.content = .telephoneNumber
    case "url": k.content = .URL
    case "street-address": k.content = .fullStreetAddress
    case "postal-code": k.content = .postalCode
    default: break
    }
    return k
  }

  /// Puts `k` on the field's view; a keyboard already up takes it at once.
  private func applyKeyboard(_ field: Field, _ k: Keyboard) {
    guard field.keyboard != k else { return }
    field.keyboard = k
    if let tv = field.textView {
      tv.keyboardType = k.type
      tv.autocapitalizationType = k.caps
      tv.autocorrectionType = k.correct
      tv.spellCheckingType = k.spell
      tv.textContentType = k.content
    } else if let tf = field.textField {
      tf.keyboardType = k.type
      tf.autocapitalizationType = k.caps
      tf.autocorrectionType = k.correct
      tf.spellCheckingType = k.spell
      tf.textContentType = k.content
    }
    if field.view.isFirstResponder { field.view.reloadInputViews() }
  }

  private func configure(_ n: UInt32, _ m: [String: Any]) {
    let multiline = (m["multiline"] as? Bool) ?? false
    let secure = (m["secure"] as? Bool) ?? false
    var f = fields[n]
    let wantsTextView = multiline && !secure
    if let existing = f, (existing.textView != nil) != wantsTextView {
      existing.view.removeFromSuperview()
      byView.removeValue(forKey: ObjectIdentifier(existing.view))
      fields.removeValue(forKey: n)
      f = nil
    }
    let field: Field
    if let f { field = f } else {
      let view: UIView
      if wantsTextView {
        let tv = PasteTextView()
        tv.onFiles = { [weak self, weak tv] providers in
          guard let self, let tv, let f = self.field(for: tv) else { return }
          self.pasteFiles(f, providers)
        }
        tv.backgroundColor = .clear
        tv.textContainer.lineFragmentPadding = 0
        tv.isScrollEnabled = true
        tv.showsVerticalScrollIndicator = false
        tv.delegate = self
        tv.keyboardDismissMode = .none
        tv.alwaysBounceVertical = false
        // The status bar's tap belongs to the content (RuneView's StatusBarTaps), not the composer.
        tv.scrollsToTop = false
        view = tv
      } else {
        let tf = UITextField()
        tf.backgroundColor = .clear
        tf.borderStyle = .none
        tf.delegate = self
        tf.addTarget(self, action: #selector(fieldChanged(_:)), for: .editingChanged)
        view = tf
      }
      view.isHidden = true
      field = Field(n: n, view: view)
      field.placeholder.numberOfLines = multiline ? 0 : 1
      field.placeholder.isUserInteractionEnabled = false
      view.addSubview(field.placeholder)
      fields[n] = field
      byView[ObjectIdentifier(view)] = n
      container?.addSubview(view)
      if let v = m["value"] as? String { field.text = v }
      field.reportedText = field.text
    }
    field.look = m
    let font = font(m)
    let fg = color(m["color"]) ?? .label
    let pad = (m["pad"] as? [NSNumber])?.map { CGFloat($0.doubleValue) } ?? [0, 0, 0, 0]
    let lineHeight = CGFloat((m["lineHeight"] as? NSNumber)?.doubleValue ?? Double(font.lineHeight))
    let para = NSMutableParagraphStyle()
    para.minimumLineHeight = lineHeight
    para.maximumLineHeight = lineHeight
    let baselineOffset = (lineHeight - font.lineHeight) / 2
    var attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg, .paragraphStyle: para, .baselineOffset: baselineOffset]
    if let tr = (m["tracking"] as? NSNumber)?.doubleValue { attrs[.kern] = tr }
    let tint = color(m["caret"]) ?? container?.tintColor
    if let tv = field.textView {
      tv.typingAttributes = attrs
      // Restyled only when the style changed: setting `attributedText` lays the whole text out again.
      let style = "\(font.fontName) \(font.pointSize) \(fg) \(lineHeight) \((m["tracking"] as? NSNumber)?.doubleValue ?? 0)"
      if !tv.text.isEmpty && tv.markedTextRange == nil && field.styled != style {
        let sel = tv.selectedRange
        field.applying = true
        tv.attributedText = NSAttributedString(string: tv.text, attributes: attrs)
        tv.selectedRange = sel
        field.applying = false
        field.styled = style
      }
      tv.font = font
      tv.textColor = fg
      tv.textContainerInset = UIEdgeInsets(top: pad[0], left: pad[3], bottom: pad[2], right: pad[1])
      if let tint { tv.tintColor = tint }
      tv.isEditable = !((m["readOnly"] as? Bool) ?? false)
      (tv as? PasteTextView)?.takesFiles = (m["pasteFiles"] as? Bool) == true
    } else if let tf = field.textField {
      tf.font = font
      tf.textColor = fg
      tf.defaultTextAttributes = attrs
      tf.isSecureTextEntry = secure
      if let tint { tf.tintColor = tint }
      tf.returnKeyType = (m["submit"] as? Bool) == true ? .go : .default
      tf.contentVerticalAlignment = .center
      tf.isEnabled = !((m["readOnly"] as? Bool) ?? false)
    }
    applyKeyboard(field, keyboard(m, multiline: field.textView != nil, secure: secure))
    field.view.semanticContentAttribute = (m["dir"] as? String) == "rtl" ? .forceRightToLeft : .unspecified
    // The placeholder keeps the text's tracking, as Rune draws it (its stand-in while the field
    // is covered sits exactly where this label does, so the two never double up).
    let placeholderColor = color(m["placeholderColor"]) ?? .placeholderText
    var placeholderAttrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: placeholderColor]
    if let tr = (m["tracking"] as? NSNumber)?.doubleValue { placeholderAttrs[.kern] = tr }
    if field.textView != nil {
      // A multi-line field's placeholder wraps over as many lines as it needs, on the text's own
      // line height, so its lines sit where typed lines (and Rune's stand-in) would.
      let wrap = para.mutableCopy() as! NSMutableParagraphStyle
      wrap.lineBreakMode = .byWordWrapping
      placeholderAttrs[.paragraphStyle] = wrap
      placeholderAttrs[.baselineOffset] = baselineOffset
    }
    field.placeholder.font = font
    field.placeholder.textColor = placeholderColor
    field.placeholder.attributedText = (m["placeholder"] as? String).map { NSAttributedString(string: $0, attributes: placeholderAttrs) }
    // VoiceOver names the field by its label, else by what its placeholder asks for (it reads no placeholder of its own on a text view).
    field.view.accessibilityLabel = [m["label"] as? String, m["placeholder"] as? String].compactMap { $0?.isEmpty == false ? $0 : nil }.first
    field.placeholder.isAccessibilityElement = false
    refreshPlaceholder(field)
    layoutPlaceholder(field)
    reportHeight(field)
    if (m["autoFocus"] as? Bool) == true, !field.view.isFirstResponder {
      DispatchQueue.main.async { field.view.becomeFirstResponder() }
    }
  }

  private func layoutPlaceholder(_ f: Field) {
    let pad = (f.look["pad"] as? [NSNumber])?.map { CGFloat($0.doubleValue) } ?? [0, 0, 0, 0]
    let b = f.view.bounds
    let lh = CGFloat((f.look["lineHeight"] as? NSNumber)?.doubleValue ?? 20)
    if f.textView != nil {
      // As tall as its wrapped lines, never past the field's own padded box.
      let w = max(0, b.width - pad[1] - pad[3])
      let fit = f.placeholder.attributedText.map { ceil($0.boundingRect(with: CGSize(width: w, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin], context: nil).height) } ?? lh
      let room = max(lh, b.height - pad[0] - pad[2])
      f.placeholder.frame = CGRect(x: pad[3], y: pad[0], width: w, height: min(max(lh, fit), room))
    } else {
      f.placeholder.frame = CGRect(x: pad[3], y: 0, width: max(0, b.width - pad[1] - pad[3]), height: b.height)
    }
  }

  /// A text view that grew (pasted lines) scrolled its text up to keep the caret in sight while it
  /// was still short. Once its box is tall enough for the text, the text comes back to the top
  /// instead of staying sliced off above it; a box at its line limit keeps the caret in view.
  private func settleOffset(_ tv: UITextView) {
    tv.layoutIfNeeded()
    let maxY = max(0, tv.contentSize.height - tv.bounds.height)
    if tv.contentOffset.y > maxY + 0.5 || (maxY < 0.5 && tv.contentOffset.y != 0) {
      tv.setContentOffset(CGPoint(x: 0, y: min(tv.contentOffset.y, maxY)), animated: false)
    }
  }

  private func refreshPlaceholder(_ f: Field) {
    f.placeholder.isHidden = !f.text.isEmpty
  }

  /// Conservative upper bound on a single printable-ASCII line's width so single-line typing skips
  /// synchronous CoreText `boundingRect` on every keystroke; any non-ASCII or near-wrap text falls
  /// through to exact `NSAttributedString.boundingRect`.
  private static func asciiSingleLineUpperWidth(_ text: String, fontSize: CGFloat, tracking: CGFloat) -> CGFloat? {
    var units: CGFloat = 0
    var count = 0
    for b in text.utf8 {
      if b < 32 || b > 126 { return nil }
      count += 1
      switch b {
      case 77, 87, 109, 119, 64, 37, 35, 38, 81, 71, 79, 68, 72, 78, 85: units += 1.2
      case 65...90: units += 0.95
      default: units += 0.85
      }
    }
    return units * fontSize + CGFloat(count) * abs(tracking)
  }

  /// A growing field's box follows its text: the text height (without the box's padding).
  private func reportHeight(_ f: Field) {
    guard let tv = f.textView else { return }
    let w = tv.bounds.width > 0 ? tv.bounds.width : 300
    let inner = w - tv.textContainerInset.left - tv.textContainerInset.right
    let lh = CGFloat((f.look["lineHeight"] as? NSNumber)?.doubleValue ?? 20)
    let raw = tv.text ?? ""
    let size = tv.font?.pointSize ?? 16
    let tracking = CGFloat((f.look["tracking"] as? NSNumber)?.doubleValue ?? 0)
    // Measured already for this text at this width and style: its height is what was sent.
    if let m = f.measured, m == (raw, inner, lh, size, tracking) { return }
    f.measured = (raw, inner, lh, size, tracking)
    var h: CGFloat
    if raw.isEmpty {
      h = lh
    } else if let upper = Self.asciiSingleLineUpperWidth(raw, fontSize: size, tracking: tracking), upper < inner {
      h = lh
    } else {
      let size = tv.attributedText.length > 0
        ? tv.attributedText.boundingRect(with: CGSize(width: inner, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).size
        : .zero
      h = max(lh, ceil(size.height))
      if raw.hasSuffix("\n") { h += lh }
    }
    if abs(h - f.lastHeight) > 0.25 {
      f.lastHeight = h
      send(f.n, ["e": "height", "height": h])
    }
  }

  private func select(_ f: Field, _ a: Int, _ b: Int) {
    if let tv = f.textView {
      tv.selectedRange = NSRange(location: a, length: max(0, b - a))
    } else if let tf = f.textField, let s = tf.position(from: tf.beginningOfDocument, offset: a), let e = tf.position(from: tf.beginningOfDocument, offset: b) {
      tf.selectedTextRange = tf.textRange(from: s, to: e)
    }
  }

  private func send(_ n: UInt32, _ v: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: v) else { return }
    data.withUnsafeBytes { buf in
      sme_field_event(n, buf.bindMemory(to: UInt8.self).baseAddress, buf.count)
    }
    App.shared.rune?.wake()
  }

  private func reportInput(_ f: Field) {
    guard !f.applying else { return }
    var start = 0, end = 0
    if let tv = f.textView {
      let r = tv.selectedRange
      start = r.location
      end = start + r.length
    } else if let tf = f.textField, let r = tf.selectedTextRange {
      start = tf.offset(from: tf.beginningOfDocument, to: r.start)
      end = tf.offset(from: tf.beginningOfDocument, to: r.end)
    }
    // The caret this edit left goes with its `input`: the selection change it also makes isn't sent again.
    if let tv = f.textView { f.lastEmittedSelection = tv.selectedRange }
    f.reportedText = f.text
    send(f.n, ["e": "input", "value": f.text, "start": start, "end": end])
    refreshPlaceholder(f)
    reportHeight(f)
    App.shared.rune?.interactive()
  }

  /// Pictures and files pasted into a field that takes them (the composer) are staged as the add
  /// button's picks are and handed to it as a paste, which attaches them as picked ones.
  private func pasteFiles(_ f: Field, _ providers: [NSItemProvider]) {
    let n = f.n
    Pickers.stage(providers, fallbackName: "Pasted") { [weak self] staged, failed in
      if !staged.isEmpty { self?.send(n, ["e": "paste", "files": staged.map(\.path), "text": ""]) }
      if failed > 0 { Pickers.shared.reportUnreadable(failed, pasted: true) }
    }
  }

  private func field(for v: UIView) -> Field? {
    byView[ObjectIdentifier(v)].flatMap { fields[$0] }
  }

  // MARK: UITextViewDelegate

  /// A text view taller than its box scrolls its text: Rune's stand-in (drawn while something covers
  /// the field) is laid out from the top, so it shifts by the same offset to show the lines this view
  /// shows, where it shows them.
  func scrollViewDidScroll(_ sv: UIScrollView) {
    guard let tv = sv as? UITextView, let f = field(for: tv) else { return }
    let y = max(0, tv.contentOffset.y)
    if abs(y - f.lastScroll) < 0.25 { return }
    f.lastScroll = y
    send(f.n, ["e": "scroll", "y": y])
  }

  func textViewDidChange(_ tv: UITextView) {
    if let f = field(for: tv) { reportInput(f) }
  }

  func textViewDidChangeSelection(_ tv: UITextView) {
    guard let f = field(for: tv), !f.applying else { return }
    let r = tv.selectedRange
    if f.lastEmittedSelection == r { return }
    // Mid-edit (the text changed, its `input` not sent yet): that `input` carries this caret.
    if let reported = f.reportedText, reported != tv.text { return }
    f.lastEmittedSelection = r
    let a = r.location
    send(f.n, ["e": "selection", "start": a, "end": a + r.length])
  }

  func textViewDidBeginEditing(_ tv: UITextView) {
    if let f = field(for: tv) {
      f.lastEmittedSelection = nil
      f.reportedText = tv.text
      send(f.n, ["e": "focus", "focused": true])
    }
  }

  func textViewDidEndEditing(_ tv: UITextView) {
    if let f = field(for: tv) { send(f.n, ["e": "focus", "focused": false]) }
  }

  // MARK: UITextFieldDelegate

  @objc private func fieldChanged(_ tf: UITextField) {
    if let f = field(for: tf) { reportInput(f) }
  }

  func textFieldDidBeginEditing(_ tf: UITextField) {
    if let f = field(for: tf) { send(f.n, ["e": "focus", "focused": true]) }
  }

  func textFieldDidEndEditing(_ tf: UITextField) {
    if let f = field(for: tf) { send(f.n, ["e": "focus", "focused": false]) }
  }

  func textFieldShouldReturn(_ tf: UITextField) -> Bool {
    guard let f = field(for: tf) else { return true }
    let len = f.text.utf16.count
    send(f.n, ["e": "key", "key": "Enter", "chord": "Enter", "mods": ["mod": false, "shift": false, "alt": false, "ctrl": false, "meta": false], "value": f.text, "start": len, "end": len, "length": len])
    if (f.look["submit"] as? Bool) == true { send(f.n, ["e": "submit"]) }
    return false
  }
}

/// The composer's text view, which also takes pictures and files: Paste is offered when the
/// pasteboard holds one (a photo copied in Photos or Safari, a file copied in Files) and hands them
/// over instead of pasting text. Only the item types are looked at until the person pastes, so
/// iOS never asks them to allow pasting.
final class PasteTextView: UITextView {
  /// Whether the field listens for pastes (`onPaste`): the composer does, a view's text box doesn't.
  var takesFiles = false
  var onFiles: (([NSItemProvider]) -> Void)?

  /// Whether an item with these types is a picture or a file rather than text (a link, rich text).
  private static func isFile(_ types: [String]) -> Bool {
    let uts = types.compactMap { UTType($0) }
    if uts.contains(where: { $0.conforms(to: .image) || $0.conforms(to: .movie) }) { return true }
    if uts.contains(where: { $0.conforms(to: .text) || $0.conforms(to: .url) || $0.conforms(to: .rtfd) || $0.conforms(to: .flatRTFD) }) { return false }
    return uts.contains { $0.conforms(to: .data) }
  }

  /// The pasteboard's items that are pictures or files, by index.
  private static func fileItems(_ pb: UIPasteboard) -> IndexSet {
    guard pb.numberOfItems > 0, let types = pb.types(forItemSet: nil) else { return [] }
    return IndexSet(types.indices.filter { isFile(types[$0]) })
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(paste(_:)), takesFiles, isEditable, !PasteTextView.fileItems(.general).isEmpty { return true }
    return super.canPerformAction(action, withSender: sender)
  }

  override func paste(_ sender: Any?) {
    let pb = UIPasteboard.general
    let items = takesFiles ? PasteTextView.fileItems(pb) : []
    guard !items.isEmpty, let onFiles else { return super.paste(sender) }
    let providers = pb.itemProviders
    onFiles(items.compactMap { $0 < providers.count ? providers[$0] : nil })
  }
}
