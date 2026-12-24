use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::cdp::client::CdpClient;
use super::cdp::types::{
    AXNode, AXProperty, AXValue, DomResolveNodeParams, DomResolveNodeResult, EvaluateParams,
    EvaluateResult, GetFullAXTreeResult,
};
use super::element::{RefFrame, RefLocatorHints, RefMap};

const MAX_SNAPSHOT_CHARS: usize = 20_000;
const MAX_SNAPSHOT_ELEMENTS: usize = 200;
const MAX_SNAPSHOT_FRAMES: usize = 32;
const MAX_FRAME_DEPTH: usize = 8;
const FRAMES_AT_ONCE: usize = 4;

pub async fn take_ax_snapshot(
    client: &CdpClient,
    session_id: &str,
    options: &SnapshotOptions,
    domain_filter: Option<&super::network::DomainFilter>,
    previous_refs: &RefMap,
    next_ref: usize,
) -> Result<(String, String, RefMap), String> {
    if options.cursor {
        return Err("AX snapshots do not support cursor discovery.".into());
    }
    let root = client
        .send_command_no_params("Page.getFrameTree", Some(session_id))
        .await?;
    let root_tree = root
        .get("frameTree")
        .ok_or("Browser did not return a frame tree")?;
    let mut pending = vec![(
        root_tree.clone(),
        Vec::<RefFrame>::new(),
        session_id.to_string(),
        true,
    )];
    let mut refs = previous_refs.clone();
    refs.set_next_ref_num(next_ref);
    let mut output = String::new();
    let mut captured = Vec::new();
    let mut omitted_frames = 0;
    while let Some((tree, mut scope, parent_session, in_parent_tree)) = pending.pop() {
        if captured.len() >= MAX_SNAPSHOT_FRAMES || scope.len() >= MAX_FRAME_DEPTH {
            omitted_frames += 1;
            continue;
        }
        let frame = tree.get("frame").ok_or("Missing frame metadata")?;
        let frame_id = frame
            .get("id")
            .and_then(Value::as_str)
            .ok_or("Missing frame id")?;
        let mut frame_session = parent_session.clone();
        // Same-process frames appear in their parent's frame tree and share
        // its CDP session. OOPIFs do not; they require their own flattened
        // target session, and a frame ID is also its target ID.
        if !in_parent_tree {
            frame_session = client
                .attach_frame(&parent_session, frame_id)
                .await
                .map_err(|error| format!("Could not attach frame {frame_id}: {error}"))?;
            client
                .send_command_no_params("Page.enable", Some(&frame_session))
                .await?;
        }
        let current_tree = client
            .send_command_no_params("Page.getFrameTree", Some(&frame_session))
            .await?;
        let current_subtree = current_tree
            .get("frameTree")
            .and_then(|tree| super::element::find_frame_tree(tree, frame_id))
            .ok_or("Frame detached during AX snapshot")?;
        let current = current_subtree
            .get("frame")
            .ok_or("Missing frame metadata")?;
        if let Some(filter) = domain_filter {
            let url = current
                .get("url")
                .and_then(Value::as_str)
                .ok_or("Missing frame URL")?;
            filter.check_url(url)?;
        }
        let loader_id = current
            .get("loaderId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or("Frame has no document loader identity")?;
        if frame
            .get("loaderId")
            .and_then(Value::as_str)
            .is_some_and(|initial| initial != loader_id)
        {
            return Err("A frame navigated during AX capture. Capture a new AX snapshot.".into());
        }
        let captured_frame = RefFrame {
            frame_id: frame_id.to_string(),
            loader_id: loader_id.to_string(),
            session_id: frame_session.clone(),
        };
        scope.push(captured_frame.clone());
        refs.set_capture_scope(Some(scope.clone()));
        let text =
            take_snapshot(client, &frame_session, options, &mut refs, Some(frame_id)).await?;
        let indent = "  ".repeat(scope.len() - 1);
        output.push_str(&format!("{indent}- frame [frame={frame_id}]\n"));
        for line in text.lines() {
            output.push_str(&format!("{indent}  {line}\n"));
        }
        captured.push(captured_frame);
        let current_iframes = refs
            .entries_sorted()
            .into_iter()
            .filter(|(ref_id, entry)| {
                refs.captured_ref_ids().contains(ref_id) && entry.role == "Iframe"
            })
            .collect::<Vec<_>>();
        if bound_snapshot_with_budget(&output, 0, MAX_SNAPSHOT_CHARS - 512).truncated {
            omitted_frames += pending.len() + current_iframes.len();
            break;
        }
        if options.selector.is_none() {
            let known_children = current_subtree.get("childFrames").and_then(Value::as_array);
            let mut children = Vec::new();
            let mut seen = HashSet::new();
            for (_, entry) in current_iframes {
                let Some(backend_id) = entry.backend_node_id else {
                    continue;
                };
                let child_id = resolve_iframe_frame_id(client, &frame_session, backend_id).await?;
                if !seen.insert(child_id.clone()) {
                    continue;
                }
                let known = known_children.and_then(|children| {
                    children.iter().find(|tree| {
                        tree.get("frame")
                            .and_then(|frame| frame.get("id"))
                            .and_then(Value::as_str)
                            == Some(child_id.as_str())
                    })
                });
                children.push(match known {
                    Some(tree) => (tree.clone(), true),
                    None => (serde_json::json!({"frame":{"id":child_id}}), false),
                });
            }
            for (child, in_tree) in children.into_iter().rev() {
                pending.push((child, scope.clone(), frame_session.clone(), in_tree));
            }
        }
    }
    for frame in &captured {
        if !super::element::frame_is_current(client, frame).await? {
            return Err("A frame navigated during AX capture. Capture a new AX snapshot.".into());
        }
    }
    let mut bounded = bound_snapshot_with_budget(&output, 0, MAX_SNAPSHOT_CHARS - 512);
    if omitted_frames > 0 {
        bounded.tree.push_str(&format!("\n[AX metadata: omittedFrames={omitted_frames}; maxFrames={MAX_SNAPSHOT_FRAMES}; maxFrameDepth={MAX_FRAME_DEPTH}]"));
    }
    refs.retain_ids(&bounded.visible_refs);
    refs.set_capture_scope(None);
    let documents = captured
        .iter()
        .map(|frame| format!("{}:{}", frame.frame_id, frame.loader_id))
        .collect::<Vec<_>>()
        .join("|");
    Ok((bounded.tree, format!("{session_id}|{documents}"), refs))
}

const PAGE_WALKER_SOURCE: &str = include_str!("../../../extension/lib/snapshot.js");
const PAGE_WALKER_WORLD: &str = "stella-browser-snapshot";
const FRAME_OWNER_OBJECT_GROUP: &str = "stella-browser-frame-owners";

struct PageFrame {
    id: String,
    url: String,
    loader_id: String,
    session_id: String,
    parent: Option<usize>,
    owner: usize,
    hidden: bool,
}

struct FrameOwner {
    frame_id: String,
    hidden: bool,
}

struct PageFrameCapture {
    tree: String,
    truncated: bool,
    refs: Vec<(String, Value, Option<i64>)>,
}

const FRAME_HIDDEN_JS: &str = r#"function() {
    const box = this.getBoundingClientRect();
    return box.width < 2 || box.height < 2 || !this.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}"#;

async fn frame_owners(client: &CdpClient, session_id: &str) -> Result<Vec<FrameOwner>, String> {
    client
        .send_command_no_params("DOM.enable", Some(session_id))
        .await?;
    client
        .send_command(
            "DOM.getDocument",
            Some(serde_json::json!({ "depth": 0 })),
            Some(session_id),
        )
        .await?;
    let mut owners = Vec::new();
    for query in ["<iframe>", "<frame>"] {
        let search = client
            .send_command(
                "DOM.performSearch",
                Some(serde_json::json!({ "query": query })),
                Some(session_id),
            )
            .await?;
        let Some(search_id) = search.get("searchId").and_then(Value::as_str) else {
            continue;
        };
        let count = search
            .get("resultCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if count > 0 {
            let found = client
                .send_command(
                    "DOM.getSearchResults",
                    Some(serde_json::json!({ "searchId": search_id, "fromIndex": 0, "toIndex": count })),
                    Some(session_id),
                )
                .await?;
            let nodes = found
                .get("nodeIds")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            owners.extend(
                futures_util::future::join_all(
                    nodes
                        .iter()
                        .map(|node| frame_owner(client, session_id, node)),
                )
                .await
                .into_iter()
                .flatten(),
            );
        }
        client
            .send_command(
                "DOM.discardSearchResults",
                Some(serde_json::json!({ "searchId": search_id })),
                Some(session_id),
            )
            .await?;
    }
    let _ = client
        .send_command(
            "Runtime.releaseObjectGroup",
            Some(serde_json::json!({ "objectGroup": FRAME_OWNER_OBJECT_GROUP })),
            Some(session_id),
        )
        .await;
    Ok(owners)
}

async fn frame_owner(client: &CdpClient, session_id: &str, node_id: &Value) -> Option<FrameOwner> {
    let described = client
        .send_command(
            "DOM.describeNode",
            Some(serde_json::json!({ "nodeId": node_id })),
            Some(session_id),
        )
        .await
        .ok()?;
    let frame_id = described
        .pointer("/node/frameId")
        .and_then(Value::as_str)?
        .to_string();
    let element = client
        .send_command(
            "DOM.resolveNode",
            Some(serde_json::json!({ "nodeId": node_id, "objectGroup": FRAME_OWNER_OBJECT_GROUP })),
            Some(session_id),
        )
        .await
        .ok()?;
    let hidden = client
        .send_command(
            "Runtime.callFunctionOn",
            Some(serde_json::json!({
                "functionDeclaration": FRAME_HIDDEN_JS,
                "objectId": element.pointer("/object/objectId")?,
                "returnByValue": true,
            })),
            Some(session_id),
        )
        .await
        .ok()?
        .pointer("/result/value")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    Some(FrameOwner { frame_id, hidden })
}

fn add_frame_tree(
    tree: &Value,
    session_id: &str,
    parent: Option<usize>,
    owner: Option<(usize, bool)>,
    frames: &mut Vec<PageFrame>,
) {
    let Some(frame) = tree.get("frame") else {
        return;
    };
    let text = |key: &str| {
        frame
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let parent = frame
        .get("parentId")
        .and_then(Value::as_str)
        .and_then(|id| frames.iter().position(|frame| frame.id == id))
        .or(parent);
    let (owner, hidden) = owner.unwrap_or((0, false));
    let index = frames.len();
    frames.push(PageFrame {
        id: text("id"),
        url: text("url"),
        loader_id: text("loaderId"),
        session_id: session_id.to_string(),
        parent,
        owner,
        hidden,
    });
    for child in tree
        .get("childFrames")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        add_frame_tree(child, session_id, Some(index), None, frames);
    }
}

async fn page_frames(
    client: &CdpClient,
    session_id: &str,
    main_only: bool,
) -> Result<(Vec<PageFrame>, usize), String> {
    let root = client
        .send_command_no_params("Page.getFrameTree", Some(session_id))
        .await?;
    let mut frames = Vec::new();
    add_frame_tree(
        root.get("frameTree")
            .ok_or("Browser did not return a frame tree")?,
        session_id,
        None,
        None,
        &mut frames,
    );
    let mut unreadable = 0;
    if main_only {
        frames.truncate(1);
        return Ok((frames, unreadable));
    }
    let mut sessions = vec![session_id.to_string()];
    while let Some(session) = sessions.pop() {
        let owners = match frame_owners(client, &session).await {
            Ok(owners) => owners,
            Err(error) if session == session_id => return Err(error),
            Err(_) => {
                unreadable += 1;
                continue;
            }
        };
        for (order, owner) in owners.into_iter().enumerate() {
            if let Some(known) = frames.iter_mut().find(|frame| frame.id == owner.frame_id) {
                known.owner = order;
                known.hidden = owner.hidden;
                continue;
            }
            if owner.hidden || frames.len() >= MAX_SNAPSHOT_FRAMES {
                unreadable += usize::from(!owner.hidden);
                continue;
            }
            match attached_frame_tree(client, &session, &owner.frame_id).await {
                Ok((child_session, tree)) => {
                    let parent = frames.iter().position(|frame| frame.session_id == session);
                    add_frame_tree(
                        &tree,
                        &child_session,
                        parent,
                        Some((order, false)),
                        &mut frames,
                    );
                    sessions.push(child_session);
                }
                Err(_) => unreadable += 1,
            }
        }
    }
    Ok((frames, unreadable))
}

async fn attached_frame_tree(
    client: &CdpClient,
    parent_session: &str,
    frame_id: &str,
) -> Result<(String, Value), String> {
    let session = client.attach_frame(parent_session, frame_id).await?;
    client
        .send_command_no_params("Page.enable", Some(&session))
        .await?;
    let tree = client
        .send_command_no_params("Page.getFrameTree", Some(&session))
        .await?;
    let tree = tree
        .get("frameTree")
        .cloned()
        .ok_or("Browser did not return a frame tree")?;
    Ok((session, tree))
}

fn frames_in_order(
    frames: &[PageFrame],
    domain_filter: Option<&super::network::DomainFilter>,
) -> Vec<(usize, Vec<RefFrame>)> {
    let mut ordered = Vec::new();
    let mut pending = vec![(0usize, Vec::new())];
    while let Some((index, mut scope)) = pending.pop() {
        let frame = &frames[index];
        if frame.hidden
            || scope.len() >= MAX_FRAME_DEPTH
            || (index > 0
                && domain_filter.is_some_and(|filter| filter.check_url(&frame.url).is_err()))
        {
            continue;
        }
        scope.push(RefFrame {
            frame_id: frame.id.clone(),
            loader_id: frame.loader_id.clone(),
            session_id: frame.session_id.clone(),
        });
        let mut children = (1..frames.len())
            .filter(|child| frames[*child].parent == Some(index))
            .collect::<Vec<_>>();
        children.sort_by_key(|child| std::cmp::Reverse(frames[*child].owner));
        pending.extend(children.into_iter().map(|child| (child, scope.clone())));
        ordered.push((index, scope));
    }
    ordered
}

fn page_walker_options(options: &SnapshotOptions) -> Value {
    let mut walker = serde_json::Map::new();
    walker.insert("interactive".into(), Value::Bool(options.interactive));
    walker.insert("compact".into(), Value::Bool(options.compact));
    walker.insert("cursor".into(), Value::Bool(options.cursor));
    if let Some(depth) = options.depth {
        walker.insert("maxDepth".into(), Value::from(depth));
    }
    if let Some(selector) = &options.selector {
        walker.insert("selector".into(), Value::String(selector.clone()));
    }
    Value::Object(walker)
}

async fn capture_page_frame(
    client: &CdpClient,
    session_id: &str,
    frame_id: &str,
    options: &SnapshotOptions,
) -> Result<PageFrameCapture, String> {
    let world = client
        .send_command(
            "Page.createIsolatedWorld",
            Some(serde_json::json!({ "frameId": frame_id, "worldName": PAGE_WALKER_WORLD })),
            Some(session_id),
        )
        .await?;
    let context_id = world
        .get("executionContextId")
        .and_then(Value::as_i64)
        .ok_or("Frame has no snapshot context")?;
    let object_group = format!("stella-browser-snapshot-{frame_id}");
    let walker = PAGE_WALKER_SOURCE.replacen("export function", "function", 1);
    let expression = format!(
        "(() => {{ {walker}\nconst elements = []; const order = [];\
         const capture = executeSnapshot({{ ...{options}, onRef: (ref, el) => {{ order.push(ref); elements.push(el); }} }});\
         elements.capture = JSON.stringify({{ tree: capture.tree, refs: capture.refs, truncated: capture.truncated, order }});\
         return elements; }})()",
        options = page_walker_options(options),
    );
    let capture = async {
        let evaluated = client
            .send_command(
                "Runtime.evaluate",
                Some(serde_json::json!({
                    "expression": expression,
                    "contextId": context_id,
                    "returnByValue": false,
                    "objectGroup": object_group,
                })),
                Some(session_id),
            )
            .await?;
        if let Some(details) = evaluated.get("exceptionDetails") {
            let message = details
                .pointer("/exception/description")
                .or_else(|| details.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("Snapshot failed in the page");
            return Err(message.lines().next().unwrap_or_default().to_string());
        }
        let object_id = evaluated
            .pointer("/result/objectId")
            .and_then(Value::as_str)
            .ok_or("Snapshot returned no result")?;
        let properties = client
            .send_command(
                "Runtime.getProperties",
                Some(serde_json::json!({ "objectId": object_id, "ownProperties": true })),
                Some(session_id),
            )
            .await?;
        let mut summary = None;
        let mut element_ids = HashMap::new();
        for property in properties
            .get("result")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let name = property.get("name").and_then(Value::as_str).unwrap_or("");
            if name == "capture" {
                summary = property
                    .pointer("/value/value")
                    .and_then(Value::as_str)
                    .and_then(|text| serde_json::from_str::<Value>(text).ok());
            } else if let (Ok(index), Some(id)) = (
                name.parse::<usize>(),
                property.pointer("/value/objectId").and_then(Value::as_str),
            ) {
                element_ids.insert(index, id.to_string());
            }
        }
        let summary = summary.ok_or("Snapshot returned no tree")?;
        let order: Vec<String> = summary
            .get("order")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|id| id.as_str().map(String::from))
            .collect();
        let backend_ids =
            futures_util::future::join_all(order.iter().enumerate().map(|(index, _)| {
                let element = element_ids.get(&index).cloned();
                async move {
                    let element = element?;
                    client
                        .send_command(
                            "DOM.describeNode",
                            Some(serde_json::json!({ "objectId": element })),
                            Some(session_id),
                        )
                        .await
                        .ok()?
                        .pointer("/node/backendNodeId")
                        .and_then(Value::as_i64)
                }
            }))
            .await;
        let backend_by_ref: HashMap<String, i64> = order
            .into_iter()
            .zip(backend_ids)
            .filter_map(|(id, backend)| backend.map(|backend| (id, backend)))
            .collect();
        let refs = summary
            .get("refs")
            .and_then(Value::as_object)
            .map(|refs| {
                let mut entries: Vec<(String, Value, Option<i64>)> = refs
                    .iter()
                    .map(|(id, data)| (id.clone(), data.clone(), backend_by_ref.get(id).copied()))
                    .collect();
                entries.sort_by_key(|(id, _, _)| id[1..].parse::<usize>().unwrap_or(usize::MAX));
                entries
            })
            .unwrap_or_default();
        Ok(PageFrameCapture {
            tree: summary
                .get("tree")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .lines()
                .filter(|line| !line.starts_with("[snapshot metadata:"))
                .collect::<Vec<_>>()
                .join("\n"),
            truncated: summary
                .get("truncated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            refs,
        })
    }
    .await;
    let _ = client
        .send_command(
            "Runtime.releaseObjectGroup",
            Some(serde_json::json!({ "objectGroup": object_group })),
            Some(session_id),
        )
        .await;
    capture
}

fn rename_walker_refs(tree: &str, renamed: &HashMap<String, String>) -> String {
    let mut output = String::with_capacity(tree.len());
    let mut rest = tree;
    while let Some(start) = rest.find("[ref=") {
        let Some(len) = rest[start..].find(']') else {
            break;
        };
        output.push_str(&rest[..start]);
        match renamed.get(&rest[start + 5..start + len]) {
            Some(id) => {
                output.push_str("[ref=");
                output.push_str(id);
                output.push(']');
            }
            None => output.push_str("[unavailable]"),
        }
        rest = &rest[start + len + 1..];
    }
    output.push_str(rest);
    output
}

pub async fn take_dom_snapshot(
    client: &CdpClient,
    session_id: &str,
    options: &SnapshotOptions,
    domain_filter: Option<&super::network::DomainFilter>,
    ref_map: &mut RefMap,
) -> Result<String, String> {
    let (frames, mut skipped_frames) =
        page_frames(client, session_id, options.selector.is_some()).await?;
    let mut ordered = frames_in_order(&frames, domain_filter);
    let mut truncated = ordered.len() > MAX_SNAPSHOT_FRAMES;
    ordered.truncate(MAX_SNAPSHOT_FRAMES);
    let mut next_ref = ref_map.next_ref_num();
    let mut output = String::new();
    for group in ordered.chunks(FRAMES_AT_ONCE) {
        if output.encode_utf16().count() >= MAX_SNAPSHOT_CHARS
            || output.lines().count() >= MAX_SNAPSHOT_ELEMENTS
        {
            truncated = true;
            break;
        }
        let captures = futures_util::future::join_all(group.iter().map(|(index, _)| {
            let frame = &frames[*index];
            capture_page_frame(client, &frame.session_id, &frame.id, options)
        }))
        .await;
        for ((index, scope), capture) in group.iter().zip(captures) {
            let main = *index == 0;
            let capture = match capture {
                Ok(capture) => capture,
                Err(error) if main => return Err(error),
                Err(_) => {
                    skipped_frames += 1;
                    continue;
                }
            };
            truncated |= capture.truncated;
            if capture.tree.trim().is_empty() || capture.tree == "(empty)" {
                continue;
            }
            ref_map.set_capture_scope((!main).then(|| scope.clone()));
            let mut renamed = HashMap::new();
            for (walker_id, data, backend_id) in capture.refs {
                let Some(backend_id) = backend_id else {
                    continue;
                };
                let ref_id = format!("e{next_ref}");
                next_ref += 1;
                ref_map.add_with_hints(
                    ref_id.clone(),
                    Some(backend_id),
                    data.get("role").and_then(Value::as_str).unwrap_or_default(),
                    data.get("name").and_then(Value::as_str).unwrap_or_default(),
                    data.get("nth")
                        .and_then(Value::as_u64)
                        .map(|nth| nth as usize),
                    RefLocatorHints::default(),
                );
                renamed.insert(walker_id, ref_id);
            }
            let tree = rename_walker_refs(&capture.tree, &renamed);
            if main {
                output.push_str(&tree);
            } else {
                let frame = &frames[*index];
                output.push_str(&format!(
                    "\n- frame [frame={}] {}",
                    frame.id,
                    serde_json::to_string(&frame.url).unwrap_or_default()
                ));
                for line in tree.lines() {
                    output.push_str("\n  ");
                    output.push_str(line);
                }
            }
        }
    }
    ref_map.set_capture_scope(None);
    ref_map.set_next_ref_num(next_ref);

    let trimmed = output.trim();
    if trimmed.is_empty() {
        ref_map.retain_ids(&HashSet::new());
        return Ok(if options.interactive {
            "(no interactive elements)".to_string()
        } else {
            "(empty page)".to_string()
        });
    }
    let bounded = bound_snapshot(trimmed, skipped_frames);
    ref_map.retain_ids(&bounded.visible_refs);
    if !truncated || bounded.truncated {
        return Ok(bounded.tree);
    }
    let body = bound_snapshot(trimmed, 0).tree;
    Ok(format!(
        "{body}\n[snapshot metadata: truncated=true; emittedElements={}; emittedChars={}; maxElements={MAX_SNAPSHOT_ELEMENTS}; maxChars={MAX_SNAPSHOT_CHARS}; skippedCrossOriginFrames={skipped_frames}]",
        bounded.emitted_elements, bounded.emitted_chars
    ))
}

#[derive(Debug, PartialEq, Eq)]
struct BoundedSnapshot {
    tree: String,
    visible_refs: HashSet<String>,
    truncated: bool,
    emitted_elements: usize,
    emitted_chars: usize,
}

const INTERACTIVE_ROLES: &[&str] = &[
    "button",
    "link",
    "textbox",
    "checkbox",
    "radio",
    "combobox",
    "listbox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "treeitem",
    "Iframe",
];

const CONTENT_ROLES: &[&str] = &[
    "heading",
    "cell",
    "gridcell",
    "columnheader",
    "rowheader",
    "listitem",
    "article",
    "region",
    "main",
    "navigation",
];

const STRUCTURAL_ROLES: &[&str] = &[
    "generic",
    "group",
    "list",
    "table",
    "row",
    "rowgroup",
    "grid",
    "treegrid",
    "menu",
    "menubar",
    "toolbar",
    "tablist",
    "tree",
    "directory",
    "document",
    "application",
    "presentation",
    "none",
    "WebArea",
    "RootWebArea",
];

#[derive(Default)]
pub struct SnapshotOptions {
    pub selector: Option<String>,
    pub interactive: bool,
    pub compact: bool,
    pub depth: Option<usize>,
    pub cursor: bool,
}

struct TreeNode {
    role: String,
    name: String,
    description: String,
    level: Option<i64>,
    checked: Option<String>,
    expanded: Option<bool>,
    selected: Option<bool>,
    disabled: Option<bool>,
    required: Option<bool>,
    value_text: Option<String>,
    backend_node_id: Option<i64>,
    children: Vec<usize>,
    parent_idx: Option<usize>,
    has_ref: bool,
    ref_id: Option<String>,
    depth: usize,
    cursor_info: Option<CursorElementInfo>,
}

#[derive(Clone)]
struct CursorElementInfo {
    kind: String,
    hints: Vec<String>,
    text: String,
}

struct RoleNameTracker {
    counts: HashMap<String, usize>,
    entries: Vec<(usize, String)>,
}

impl RoleNameTracker {
    fn new() -> Self {
        Self {
            counts: HashMap::new(),
            entries: Vec::new(),
        }
    }

    fn track(&mut self, role: &str, name: &str, node_idx: usize) -> usize {
        let key = format!("{}:{}", role, name);
        let count = self.counts.entry(key.clone()).or_insert(0);
        let nth = *count;
        *count += 1;
        self.entries.push((node_idx, key));
        nth
    }

    fn get_duplicates(&self) -> HashMap<String, usize> {
        self.counts
            .iter()
            .filter(|(_, &count)| count > 1)
            .map(|(key, &count)| (key.clone(), count))
            .collect()
    }
}

fn drop_subtrees(nodes: &mut Vec<AXNode>, mut pending: Vec<String>) {
    if pending.is_empty() {
        return;
    }
    let mut dropped = HashSet::new();
    let children: HashMap<String, Vec<String>> = nodes
        .iter()
        .map(|n| (n.node_id.clone(), n.child_ids.clone().unwrap_or_default()))
        .collect();
    while let Some(id) = pending.pop() {
        if let Some(ids) = children.get(&id) {
            if dropped.insert(id) {
                pending.extend(ids.iter().cloned());
            }
        }
    }
    nodes.retain(|n| !dropped.contains(&n.node_id));
}

async fn field_is_readable(
    client: &CdpClient,
    session_id: &str,
    backend_node_id: Option<i64>,
) -> bool {
    let Some(backend_node_id) = backend_node_id else {
        return false;
    };
    let resolved: Result<DomResolveNodeResult, String> = client
        .send_command_typed(
            "DOM.resolveNode",
            &DomResolveNodeParams {
                backend_node_id: Some(backend_node_id),
                node_id: None,
                object_group: Some("stella-browser".to_string()),
            },
            Some(session_id),
        )
        .await;
    let Some(object_id) = resolved.ok().and_then(|r| r.object.object_id) else {
        return false;
    };
    let sensitive = super::element::field_is_sensitive(client, session_id, &object_id).await;
    let _ = client
        .send_command(
            "Runtime.releaseObject",
            Some(serde_json::json!({ "objectId": object_id })),
            Some(session_id),
        )
        .await;
    !sensitive
}

pub async fn take_snapshot(
    client: &CdpClient,
    session_id: &str,
    options: &SnapshotOptions,
    ref_map: &mut RefMap,
    frame_id: Option<&str>,
) -> Result<String, String> {
    client
        .send_command_no_params("DOM.enable", Some(session_id))
        .await?;
    client
        .send_command_no_params("Accessibility.enable", Some(session_id))
        .await?;

    let selector_backend_ids: Option<std::collections::HashSet<i64>> =
        if let Some(ref selector) = options.selector {
            let js = format!(
                "document.querySelector({})",
                serde_json::to_string(selector).unwrap_or_default()
            );
            let result: EvaluateResult = client
                .send_command_typed(
                    "Runtime.evaluate",
                    &EvaluateParams {
                        expression: js,
                        return_by_value: Some(false),
                        await_promise: Some(false),
                    },
                    Some(session_id),
                )
                .await?;

            let object_id = result
                .result
                .object_id
                .ok_or_else(|| format!("Selector '{}' did not match any element", selector))?;

            let describe: Value = client
                .send_command(
                    "DOM.describeNode",
                    Some(serde_json::json!({ "objectId": object_id, "depth": -1 })),
                    Some(session_id),
                )
                .await?;

            let root_node = describe
                .get("node")
                .ok_or_else(|| format!("Could not resolve DOM node for selector '{}'", selector))?;

            let mut ids = std::collections::HashSet::new();
            collect_backend_node_ids(root_node, &mut ids);

            if ids.is_empty() {
                return Err(format!(
                    "Could not resolve backendNodeId for selector '{}'",
                    selector
                ));
            }

            Some(ids)
        } else {
            None
        };

    let mut ax_tree: GetFullAXTreeResult = client
        .send_command_typed(
            "Accessibility.getFullAXTree",
            &match frame_id {
                Some(id) => serde_json::json!({"frameId": id}),
                None => serde_json::json!({}),
            },
            Some(session_id),
        )
        .await?;

    let mut hidden: Vec<String> = Vec::new();
    for node in &mut ax_tree.nodes {
        if extract_ax_string(&node.value).is_empty()
            || !matches!(
                extract_ax_string(&node.role).as_str(),
                "textbox" | "searchbox" | "spinbutton" | "combobox"
            )
        {
            continue;
        }
        if !field_is_readable(client, session_id, node.backend_d_o_m_node_id).await {
            if let Some(value) = &mut node.value {
                value.value = Some(Value::from("<hidden>"));
            }
            hidden.extend(node.child_ids.take().into_iter().flatten());
        }
    }
    drop_subtrees(&mut ax_tree.nodes, hidden);

    let (tree_nodes, root_indices) = build_tree(&ax_tree.nodes);

    let effective_roots = if let Some(ref id_set) = selector_backend_ids {
        let in_subtree: Vec<bool> = tree_nodes
            .iter()
            .map(|n| n.backend_node_id.is_some_and(|bid| id_set.contains(&bid)))
            .collect();

        let mut roots = Vec::new();
        for (idx, node) in tree_nodes.iter().enumerate() {
            if !in_subtree[idx] {
                continue;
            }
            let parent_in_subtree = node.parent_idx.is_some_and(|pidx| in_subtree[pidx]);
            if !parent_in_subtree {
                roots.push(idx);
            }
        }

        if roots.is_empty() {
            return Err(format!(
                "No accessibility node found for selector '{}'",
                options.selector.as_deref().unwrap_or("")
            ));
        }
        roots
    } else {
        root_indices
    };

    let mut tracker = RoleNameTracker::new();
    let mut next_ref: usize = ref_map.next_ref_num();

    let mut nodes_with_refs: Vec<(usize, usize)> = Vec::new();

    let cursor_elements: HashMap<i64, CursorElementInfo> = if options.cursor {
        find_cursor_interactive_elements(client, session_id)
            .await
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    for (idx, node) in tree_nodes.iter().enumerate() {
        let role = node.role.as_str();
        let should_ref = if INTERACTIVE_ROLES.contains(&role) {
            true
        } else if CONTENT_ROLES.contains(&role) {
            !node.name.is_empty()
        } else if options.cursor {
            node.backend_node_id
                .is_some_and(|bid| cursor_elements.contains_key(&bid))
        } else {
            false
        };

        if should_ref {
            let nth = tracker.track(role, &node.name, idx);
            nodes_with_refs.push((idx, nth));
        }
    }

    let duplicates = tracker.get_duplicates();

    let mut tree_nodes = tree_nodes;
    for (idx, nth) in &nodes_with_refs {
        let node = &tree_nodes[*idx];
        let key = format!("{}:{}", node.role, node.name);
        let actual_nth = if duplicates.contains_key(&key) {
            Some(*nth)
        } else {
            None
        };

        let ref_id = if ref_map.has_capture_scope() {
            ref_map.scoped_ref_id(tree_nodes[*idx].backend_node_id)
        } else {
            let id = format!("e{}", next_ref);
            next_ref += 1;
            id
        };

        let backend_node_id = tree_nodes[*idx].backend_node_id;
        let role = tree_nodes[*idx].role.clone();
        let name = tree_nodes[*idx].name.clone();
        let hints = RefLocatorHints {
            description: tree_nodes[*idx].description.clone(),
            value_text: tree_nodes[*idx].value_text.clone().unwrap_or_default(),
            ancestor_path: build_ref_ancestor_path(&tree_nodes, *idx, 3),
        };

        ref_map.add_with_hints(
            ref_id.clone(),
            backend_node_id,
            &role,
            &name,
            actual_nth,
            hints,
        );

        tree_nodes[*idx].has_ref = true;
        tree_nodes[*idx].ref_id = Some(ref_id);
    }

    if options.cursor {
        for (idx, _) in &nodes_with_refs {
            if let Some(bid) = tree_nodes[*idx].backend_node_id {
                if let Some(cursor_info) = cursor_elements.get(&bid) {
                    tree_nodes[*idx].cursor_info = Some((*cursor_info).clone());
                }
            }
        }
    }

    if !ref_map.has_capture_scope() {
        ref_map.set_next_ref_num(next_ref);
    }

    let mut output = String::new();
    for &root_idx in &effective_roots {
        render_tree(&tree_nodes, root_idx, 0, &mut output, options);
    }

    if options.compact {
        output = compact_tree(&output, options.interactive);
    }

    let mut skipped_cross_origin_frames = 0usize;
    if frame_id.is_none() {
        let mut iframe_snapshots: Vec<(String, String)> = Vec::new();
        for node in tree_nodes.iter() {
            if node.role != "Iframe" || !node.has_ref {
                continue;
            }
            let Some(bid) = node.backend_node_id else {
                continue;
            };
            let ref_id = node.ref_id.as_deref().unwrap_or("");
            if let Ok(child_fid) = resolve_iframe_frame_id(client, session_id, bid).await {
                if let Ok(child_text) = Box::pin(take_snapshot(
                    client,
                    session_id,
                    options,
                    ref_map,
                    Some(&child_fid),
                ))
                .await
                {
                    if !child_text.is_empty()
                        && child_text != "(empty page)"
                        && child_text != "(no interactive elements)"
                    {
                        iframe_snapshots.push((ref_id.to_string(), child_text));
                    }
                } else {
                    skipped_cross_origin_frames += 1;
                }
            } else {
                skipped_cross_origin_frames += 1;
            }
        }

        for (ref_id, child_text) in iframe_snapshots {
            let marker = format!("[ref={}]", ref_id);
            if let Some(pos) = output.find(&marker) {
                let line_end = output[pos..]
                    .find('\n')
                    .map(|i| pos + i)
                    .unwrap_or(output.len());
                let line_start = output[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
                let iframe_line = &output[line_start..line_end];
                let iframe_indent = iframe_line.len() - iframe_line.trim_start().len();
                let child_indent = iframe_indent + 2;
                let prefix = " ".repeat(child_indent);

                let indented_child: String = child_text
                    .lines()
                    .map(|line| format!("{}{}\n", prefix, line))
                    .collect();

                if line_end == output.len() {
                    output.push('\n');
                    output.push_str(&indented_child);
                } else {
                    output.insert_str(line_end + 1, &indented_child);
                }
            }
        }
    }

    let trimmed = output.trim().to_string();

    if trimmed.is_empty() {
        if frame_id.is_none() {
            ref_map.retain_ids(&HashSet::new());
        }
        if options.interactive {
            return Ok("(no interactive elements)".to_string());
        }
        return Ok("(empty page)".to_string());
    }

    if frame_id.is_some() {
        return Ok(trimmed);
    }

    let bounded = bound_snapshot(&trimmed, skipped_cross_origin_frames);
    ref_map.retain_ids(&bounded.visible_refs);
    Ok(bounded.tree)
}

async fn resolve_iframe_frame_id(
    client: &CdpClient,
    session_id: &str,
    backend_node_id: i64,
) -> Result<String, String> {
    let describe: Value = client
        .send_command(
            "DOM.describeNode",
            Some(serde_json::json!({ "backendNodeId": backend_node_id, "depth": 1 })),
            Some(session_id),
        )
        .await?;

    if let Some(frame_id) = describe
        .get("node")
        .and_then(|n| n.get("contentDocument"))
        .and_then(|cd| cd.get("frameId"))
        .and_then(|v| v.as_str())
    {
        return Ok(frame_id.to_string());
    }

    describe
        .get("node")
        .and_then(|n| n.get("frameId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Could not resolve iframe frame ID".to_string())
}

async fn find_cursor_interactive_elements(
    client: &CdpClient,
    session_id: &str,
) -> Result<HashMap<i64, CursorElementInfo>, String> {
    let js = r#"
(function() {
    var results = [];
    if (!document.body) return results;

    var interactiveRoles = {
        'button':1, 'link':1, 'textbox':1, 'checkbox':1, 'radio':1, 'combobox':1, 'listbox':1,
        'menuitem':1, 'menuitemcheckbox':1, 'menuitemradio':1, 'option':1, 'searchbox':1,
        'slider':1, 'spinbutton':1, 'switch':1, 'tab':1, 'treeitem':1
    };
    var interactiveTags = {
        'a':1, 'button':1, 'input':1, 'select':1, 'textarea':1, 'details':1, 'summary':1
    };

    var allElements = document.body.querySelectorAll('*');
    for (var i = 0; i < allElements.length; i++) {
        var el = allElements[i];

        if (el.closest && el.closest('[hidden], [aria-hidden="true"]')) continue;

        var tagName = el.tagName.toLowerCase();
        if (interactiveTags[tagName]) continue;

        var role = el.getAttribute('role');
        if (role && interactiveRoles[role.toLowerCase()]) continue;

        var computedStyle = getComputedStyle(el);
        var hasCursorPointer = computedStyle.cursor === 'pointer';
        var hasOnClick = el.hasAttribute('onclick') || el.onclick !== null;
        var tabIndex = el.getAttribute('tabindex');
        var hasTabIndex = tabIndex !== null && tabIndex !== '-1';
        var ce = el.getAttribute('contenteditable');
        var isEditable = ce === '' || ce === 'true';

        if (!hasCursorPointer && !hasOnClick && !hasTabIndex && !isEditable) continue;

        // Skip elements that only inherit cursor:pointer from an ancestor
        if (hasCursorPointer && !hasOnClick && !hasTabIndex && !isEditable) {
            var parent = el.parentElement;
            if (parent && getComputedStyle(parent).cursor === 'pointer') continue;
        }

        var text = (el.textContent || '').trim().slice(0, 100);

        var rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;

        el.setAttribute('data-__ab-ci', String(results.length));
        results.push({
            text: text,
            tagName: tagName,
            hasOnClick: hasOnClick,
            hasCursorPointer: hasCursorPointer,
            hasTabIndex: hasTabIndex,
            isEditable: isEditable
        });
    }
    return results;
})()
"#;

    let result: EvaluateResult = client
        .send_command_typed(
            "Runtime.evaluate",
            &EvaluateParams {
                expression: js.to_string(),
                return_by_value: Some(true),
                await_promise: Some(false),
            },
            Some(session_id),
        )
        .await?;

    let elements: Vec<Value> = result
        .result
        .value
        .and_then(|v| serde_json::from_value::<Vec<Value>>(v).ok())
        .unwrap_or_default();

    if elements.is_empty() {
        return Ok(HashMap::new());
    }

    let doc: Value = client
        .send_command(
            "DOM.getDocument",
            Some(serde_json::json!({ "depth": 0 })),
            Some(session_id),
        )
        .await?;

    let root_node_id = doc
        .get("root")
        .and_then(|r| r.get("nodeId"))
        .and_then(|v| v.as_i64())
        .ok_or("DOM.getDocument did not return root nodeId")?;

    let query_result: Value = client
        .send_command(
            "DOM.querySelectorAll",
            Some(serde_json::json!({
                "nodeId": root_node_id,
                "selector": "[data-__ab-ci]"
            })),
            Some(session_id),
        )
        .await?;

    let node_ids: Vec<i64> = query_result
        .get("nodeIds")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect())
        .unwrap_or_default();

    let describe_futures: Vec<_> = node_ids
        .iter()
        .map(|&node_id| {
            client.send_command(
                "DOM.describeNode",
                Some(serde_json::json!({ "nodeId": node_id })),
                Some(session_id),
            )
        })
        .collect();

    let describe_results = futures_util::future::join_all(describe_futures).await;

    let mut idx_to_backend: HashMap<usize, i64> = HashMap::new();
    for desc in describe_results.into_iter().flatten() {
        let backend_id = desc
            .get("node")
            .and_then(|n| n.get("backendNodeId"))
            .and_then(|v| v.as_i64());
        let ci_attr = desc
            .get("node")
            .and_then(|n| n.get("attributes"))
            .and_then(|a| a.as_array())
            .and_then(|attrs| {
                // attributes is a flat array: [name, value, name, value, ...]
                attrs
                    .iter()
                    .enumerate()
                    .find(|(_, v)| v.as_str() == Some("data-__ab-ci"))
                    .and_then(|(i, _)| attrs.get(i + 1))
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<usize>().ok())
            });
        if let (Some(bid), Some(idx)) = (backend_id, ci_attr) {
            idx_to_backend.insert(idx, bid);
        }
    }

    let cleanup_js =
        r#"(function(){ var els = document.querySelectorAll('[data-__ab-ci]'); for (var i = 0; i < els.length; i++) els[i].removeAttribute('data-__ab-ci'); return els.length; })()"#.to_string();
    if let Err(e) = client
        .send_command_typed::<EvaluateParams, EvaluateResult>(
            "Runtime.evaluate",
            &EvaluateParams {
                expression: cleanup_js,
                return_by_value: Some(true),
                await_promise: Some(false),
            },
            Some(session_id),
        )
        .await
    {
        eprintln!("[stella-browser] Warning: failed to clean up data-__ab-ci attributes: {e}");
    }

    let mut map: HashMap<i64, CursorElementInfo> = HashMap::new();
    for (i, elem) in elements.iter().enumerate() {
        let backend_node_id = idx_to_backend.get(&i).copied();

        let has_cursor_pointer = elem
            .get("hasCursorPointer")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let has_on_click = elem
            .get("hasOnClick")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let has_tab_index = elem
            .get("hasTabIndex")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let is_editable = elem
            .get("isEditable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let kind = if has_cursor_pointer || has_on_click {
            "clickable"
        } else if is_editable {
            "editable"
        } else {
            "focusable"
        };

        let mut hints: Vec<String> = Vec::new();
        if has_cursor_pointer {
            hints.push("cursor:pointer".to_string());
        }
        if has_on_click {
            hints.push("onclick".to_string());
        }
        if has_tab_index {
            hints.push("tabindex".to_string());
        }
        if is_editable {
            hints.push("contenteditable".to_string());
        }

        let text = elem
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        if let Some(bid) = backend_node_id {
            map.insert(
                bid,
                CursorElementInfo {
                    kind: kind.to_string(),
                    hints,
                    text,
                },
            );
        }
    }

    Ok(map)
}

fn build_tree(nodes: &[AXNode]) -> (Vec<TreeNode>, Vec<usize>) {
    let mut tree_nodes: Vec<TreeNode> = Vec::with_capacity(nodes.len());
    let mut id_to_idx: HashMap<String, usize> = HashMap::new();

    for (i, node) in nodes.iter().enumerate() {
        let role = extract_ax_string(&node.role);
        let name = extract_ax_string(&node.name);
        let description = extract_ax_string(&node.description);
        let value_text = extract_ax_string_opt(&node.value);

        let (level, checked, expanded, selected, disabled, required) =
            extract_properties(&node.properties);

        if node.ignored.unwrap_or(false) && role != "RootWebArea" {
            tree_nodes.push(TreeNode {
                role: String::new(),
                name: String::new(),
                description: String::new(),
                level: None,
                checked: None,
                expanded: None,
                selected: None,
                disabled: None,
                required: None,
                value_text: None,
                backend_node_id: None,
                children: Vec::new(),
                parent_idx: None,
                has_ref: false,
                ref_id: None,
                depth: 0,
                cursor_info: None,
            });
            id_to_idx.insert(node.node_id.clone(), i);
            continue;
        }

        tree_nodes.push(TreeNode {
            role,
            name,
            description,
            level,
            checked,
            expanded,
            selected,
            disabled,
            required,
            value_text,
            backend_node_id: node.backend_d_o_m_node_id,
            children: Vec::new(),
            parent_idx: None,
            has_ref: false,
            ref_id: None,
            depth: 0,
            cursor_info: None,
        });
        id_to_idx.insert(node.node_id.clone(), i);
    }

    for (i, node) in nodes.iter().enumerate() {
        if let Some(ref child_ids) = node.child_ids {
            for cid in child_ids {
                if let Some(&child_idx) = id_to_idx.get(cid) {
                    tree_nodes[i].children.push(child_idx);
                    tree_nodes[child_idx].parent_idx = Some(i);
                }
            }
        }
    }

    let mut root_indices = Vec::new();
    let children_exist: Vec<bool> = nodes.iter().map(|_| false).collect();
    let mut is_child = children_exist;
    for node in &tree_nodes {
        for &child in &node.children {
            is_child[child] = true;
        }
    }
    for (i, &is_c) in is_child.iter().enumerate() {
        if !is_c {
            root_indices.push(i);
        }
    }

    fn set_depth(nodes: &mut [TreeNode], idx: usize, depth: usize) {
        nodes[idx].depth = depth;
        let children: Vec<usize> = nodes[idx].children.clone();
        for child_idx in children {
            set_depth(nodes, child_idx, depth + 1);
        }
    }

    for &root in &root_indices {
        set_depth(&mut tree_nodes, root, 0);
    }

    (tree_nodes, root_indices)
}

fn build_ref_ancestor_path(nodes: &[TreeNode], idx: usize, max_len: usize) -> Vec<String> {
    let mut path = Vec::new();
    let mut current = nodes[idx].parent_idx;

    while let Some(parent_idx) = current {
        let parent = &nodes[parent_idx];
        current = parent.parent_idx;

        if parent.role.is_empty() {
            continue;
        }
        if parent.name.is_empty()
            && matches!(
                parent.role.as_str(),
                "RootWebArea" | "WebArea" | "none" | "generic" | "group" | "presentation"
            )
        {
            continue;
        }

        path.push(format!("{}:{}", parent.role, parent.name));
        if path.len() >= max_len {
            break;
        }
    }

    path.reverse();
    path
}

fn render_tree(
    nodes: &[TreeNode],
    idx: usize,
    indent: usize,
    output: &mut String,
    options: &SnapshotOptions,
) {
    let node = &nodes[idx];

    if node.role.is_empty() {
        for &child in &node.children {
            render_tree(nodes, child, indent, output, options);
        }
        return;
    }

    if let Some(max_depth) = options.depth {
        if indent > max_depth {
            return;
        }
    }

    let role = &node.role;

    if role == "RootWebArea" || role == "WebArea" {
        for &child in &node.children {
            render_tree(nodes, child, indent, output, options);
        }
        return;
    }

    if options.interactive && !node.has_ref {
        for &child in &node.children {
            render_tree(nodes, child, indent, output, options);
        }
        return;
    }

    let prefix = "  ".repeat(indent);
    let mut line = format!("{}- {}", prefix, role);

    let display_name = if !node.name.is_empty() {
        &node.name
    } else if let Some(ref ci) = node.cursor_info {
        &ci.text
    } else {
        &node.name
    };
    if !display_name.is_empty() {
        line.push_str(&format!(
            " {}",
            serde_json::to_string(display_name).unwrap_or_default()
        ));
    }

    let mut attrs = Vec::new();

    if let Some(level) = node.level {
        attrs.push(format!("level={}", level));
    }
    if let Some(ref checked) = node.checked {
        attrs.push(format!("checked={}", checked));
    }
    if let Some(expanded) = node.expanded {
        attrs.push(format!("expanded={}", expanded));
    }
    if let Some(selected) = node.selected {
        if selected {
            attrs.push("selected".to_string());
        }
    }
    if let Some(disabled) = node.disabled {
        if disabled {
            attrs.push("disabled".to_string());
        }
    }
    if let Some(required) = node.required {
        if required {
            attrs.push("required".to_string());
        }
    }

    if let Some(ref ref_id) = node.ref_id {
        attrs.push(format!("ref={}", ref_id));
    }

    if !attrs.is_empty() {
        line.push_str(&format!(" [{}]", attrs.join(", ")));
    }

    if let Some(ref cursor_info) = node.cursor_info {
        line.push_str(&format!(
            " {} [{}]",
            &cursor_info.kind,
            &cursor_info.hints.join(", ")
        ));
    }

    if let Some(ref val) = node.value_text {
        if !val.is_empty() && val != &node.name {
            line.push_str(&format!(
                ": {}",
                serde_json::to_string(val).unwrap_or_default()
            ));
        }
    }

    output.push_str(&line);
    output.push('\n');

    for &child in &node.children {
        render_tree(nodes, child, indent + 1, output, options);
    }
}

fn compact_tree(tree: &str, interactive: bool) -> String {
    let lines: Vec<&str> = tree.lines().collect();
    if lines.is_empty() {
        return String::new();
    }

    let mut keep = vec![false; lines.len()];

    for (i, line) in lines.iter().enumerate() {
        if line.contains("[ref=") || line.contains(": ") {
            keep[i] = true;
            let my_indent = count_indent(line);
            for j in (0..i).rev() {
                let ancestor_indent = count_indent(lines[j]);
                if ancestor_indent < my_indent {
                    keep[j] = true;
                    if ancestor_indent == 0 {
                        break;
                    }
                }
            }
        }
    }

    let result: Vec<&str> = lines
        .iter()
        .enumerate()
        .filter(|(i, _)| keep[*i])
        .map(|(_, line)| *line)
        .collect();

    let output = result.join("\n");
    if output.trim().is_empty() && interactive {
        return "(no interactive elements)".to_string();
    }
    output
}

fn count_indent(line: &str) -> usize {
    let trimmed = line.trim_start();
    (line.len() - trimmed.len()) / 2
}

fn bound_snapshot(tree: &str, skipped_cross_origin_frames: usize) -> BoundedSnapshot {
    bound_snapshot_with_budget(tree, skipped_cross_origin_frames, MAX_SNAPSHOT_CHARS)
}

fn bound_snapshot_with_budget(
    tree: &str,
    skipped_cross_origin_frames: usize,
    max_chars: usize,
) -> BoundedSnapshot {
    let mut lines = Vec::new();
    let mut emitted_chars = 0usize;
    let mut truncated = false;

    for line in tree.lines() {
        let line_chars = line.encode_utf16().count() + 1;
        if lines.len() >= MAX_SNAPSHOT_ELEMENTS
            || emitted_chars.saturating_add(line_chars) > max_chars
        {
            truncated = true;
            break;
        }
        lines.push(line);
        emitted_chars += line_chars;
    }

    let emitted_elements = lines.len();
    let mut bounded_tree = lines.join("\n");
    let visible_refs = collect_visible_refs(&bounded_tree);

    if truncated || skipped_cross_origin_frames > 0 {
        if !bounded_tree.is_empty() {
            bounded_tree.push('\n');
        }
        bounded_tree.push_str(&format!(
            "[snapshot metadata: truncated={truncated}; emittedElements={emitted_elements}; emittedChars={emitted_chars}; maxElements={MAX_SNAPSHOT_ELEMENTS}; maxChars={MAX_SNAPSHOT_CHARS}; skippedCrossOriginFrames={skipped_cross_origin_frames}]"
        ));
    }

    BoundedSnapshot {
        tree: bounded_tree,
        visible_refs,
        truncated,
        emitted_elements,
        emitted_chars,
    }
}

fn collect_visible_refs(tree: &str) -> HashSet<String> {
    let mut refs = HashSet::new();
    let mut remainder = tree;

    while let Some(start) = remainder.find("ref=e") {
        let after_prefix = &remainder[start + "ref=".len()..];
        let digit_count = after_prefix[1..]
            .chars()
            .take_while(|ch| ch.is_ascii_digit())
            .count();
        if digit_count > 0 {
            refs.insert(after_prefix[..1 + digit_count].to_string());
        }
        remainder = &after_prefix[1..];
    }

    refs
}

fn extract_ax_string(value: &Option<AXValue>) -> String {
    match value {
        Some(v) => match &v.value {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::Bool(b)) => b.to_string(),
            _ => String::new(),
        },
        None => String::new(),
    }
}

fn extract_ax_string_opt(value: &Option<AXValue>) -> Option<String> {
    match value {
        Some(v) => match &v.value {
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            Some(Value::Number(n)) => Some(n.to_string()),
            _ => None,
        },
        None => None,
    }
}

type NodeProperties = (
    Option<i64>,
    Option<String>,
    Option<bool>,
    Option<bool>,
    Option<bool>,
    Option<bool>,
);

fn extract_properties(props: &Option<Vec<AXProperty>>) -> NodeProperties {
    let mut level = None;
    let mut checked = None;
    let mut expanded = None;
    let mut selected = None;
    let mut disabled = None;
    let mut required = None;

    if let Some(properties) = props {
        for prop in properties {
            match prop.name.as_str() {
                "level" => {
                    level = prop.value.value.as_ref().and_then(|v| v.as_i64());
                }
                "checked" => {
                    checked = prop.value.value.as_ref().map(|v| match v {
                        Value::String(s) => s.clone(),
                        Value::Bool(b) => b.to_string(),
                        _ => "false".to_string(),
                    });
                }
                "expanded" => {
                    expanded = prop.value.value.as_ref().and_then(|v| v.as_bool());
                }
                "selected" => {
                    selected = prop.value.value.as_ref().and_then(|v| v.as_bool());
                }
                "disabled" => {
                    disabled = prop.value.value.as_ref().and_then(|v| v.as_bool());
                }
                "required" => {
                    required = prop.value.value.as_ref().and_then(|v| v.as_bool());
                }
                _ => {}
            }
        }
    }

    (level, checked, expanded, selected, disabled, required)
}

fn build_dedup_set(ref_map: &RefMap) -> std::collections::HashSet<String> {
    ref_map
        .entries_sorted()
        .into_iter()
        .filter(|(_, entry)| !entry.name.is_empty())
        .map(|(_, entry)| entry.name.to_lowercase())
        .collect()
}

fn collect_backend_node_ids(node: &Value, ids: &mut std::collections::HashSet<i64>) {
    if let Some(id) = node.get("backendNodeId").and_then(|v| v.as_i64()) {
        ids.insert(id);
    }
    if let Some(children) = node.get("children").and_then(|v| v.as_array()) {
        for child in children {
            collect_backend_node_ids(child, ids);
        }
    }
    if let Some(shadow) = node.get("shadowRoots").and_then(|v| v.as_array()) {
        for child in shadow {
            collect_backend_node_ids(child, ids);
        }
    }
    if let Some(doc) = node.get("contentDocument") {
        collect_backend_node_ids(doc, ids);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compact_tree_empty_interactive() {
        let result = compact_tree("- generic\n", true);
        assert_eq!(result, "(no interactive elements)");
    }

    #[test]
    fn bounded_snapshot_caps_elements_and_exposes_only_visible_refs() {
        let input = (1..=250)
            .map(|idx| format!("- button \"Button {idx}\" [ref=e{idx}]"))
            .collect::<Vec<_>>()
            .join("\n");

        let result = bound_snapshot(&input, 0);

        assert!(result.truncated);
        assert_eq!(result.emitted_elements, MAX_SNAPSHOT_ELEMENTS);
        assert!(result.emitted_chars <= MAX_SNAPSHOT_CHARS);
        assert!(result.visible_refs.contains("e1"));
        assert!(result.visible_refs.contains("e200"));
        assert!(!result.visible_refs.contains("e201"));
        assert_eq!(result.visible_refs.len(), MAX_SNAPSHOT_ELEMENTS);
        assert!(result
            .tree
            .contains("[snapshot metadata: truncated=true; emittedElements=200;"));
        assert!(result.tree.contains("maxElements=200; maxChars=20000;"));
        assert!(!result.tree.contains("Button 201"));
    }

    #[test]
    fn bounded_snapshot_caps_utf16_characters_without_splitting_lines() {
        let long_line = format!("- text: {}x", "🙂".repeat(9_995));
        assert_eq!(long_line.encode_utf16().count() + 1, MAX_SNAPSHOT_CHARS);
        let input = format!("{long_line}\n- button \"hidden\" [ref=e1]");

        let result = bound_snapshot(&input, 0);

        assert!(result.truncated);
        assert_eq!(result.emitted_elements, 1);
        assert_eq!(result.emitted_chars, MAX_SNAPSHOT_CHARS);
        assert!(result.visible_refs.is_empty());
        assert!(!result.tree.contains("ref=e1"));
    }

    #[test]
    fn bounded_snapshot_metadata_matches_extension_shape_for_frame_skips() {
        let result = bound_snapshot("- button \"OK\" [ref=e1]", 2);

        assert!(!result.truncated);
        assert_eq!(result.visible_refs, HashSet::from(["e1".to_string()]));
        assert!(result.tree.ends_with(
            "[snapshot metadata: truncated=false; emittedElements=1; emittedChars=23; maxElements=200; maxChars=20000; skippedCrossOriginFrames=2]"
        ));
    }

    #[test]
    fn ref_map_prunes_handles_not_present_in_bounded_snapshot() {
        let mut ref_map = RefMap::new();
        ref_map.add("e1".to_string(), Some(1), "button", "Visible", None);
        ref_map.add("e2".to_string(), Some(2), "button", "Hidden", None);
        let bounded = bound_snapshot("- button \"Visible\" [ref=e1]", 0);

        ref_map.retain_ids(&bounded.visible_refs);

        assert!(ref_map.get("e1").is_some());
        assert!(ref_map.get("e2").is_none());
    }

    #[test]
    fn test_role_name_tracker() {
        let mut tracker = RoleNameTracker::new();
        assert_eq!(tracker.track("button", "Submit", 0), 0);
        assert_eq!(tracker.track("button", "Submit", 1), 1);
        assert_eq!(tracker.track("button", "Cancel", 2), 0);

        let dups = tracker.get_duplicates();
        assert!(dups.contains_key("button:Submit"));
        assert!(!dups.contains_key("button:Cancel"));
    }

    #[test]
    fn test_dedup_set_from_ref_map_names() {
        let mut ref_map = RefMap::new();
        ref_map.add("e1".to_string(), Some(1), "link", "Example Link", None);
        ref_map.add("e2".to_string(), Some(2), "button", "Submit", None);

        let set = build_dedup_set(&ref_map);
        assert!(set.contains("example link"));
        assert!(set.contains("submit"));
        assert!(!set.contains("other text"));
    }

    #[test]
    fn test_dedup_set_case_insensitive() {
        let mut ref_map = RefMap::new();
        ref_map.add("e1".to_string(), Some(1), "button", "Submit Form", None);

        let set = build_dedup_set(&ref_map);
        assert!(set.contains("submit form"));
        assert!(!set.contains("Submit Form"));
    }

    #[test]
    fn test_dedup_set_skips_empty_names() {
        let mut ref_map = RefMap::new();
        ref_map.add("e1".to_string(), Some(1), "generic", "", None);
        ref_map.add("e2".to_string(), Some(2), "button", "OK", None);

        let set = build_dedup_set(&ref_map);
        assert_eq!(set.len(), 1);
        assert!(set.contains("ok"));
    }
}
