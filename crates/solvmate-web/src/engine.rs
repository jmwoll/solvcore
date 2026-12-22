//! Pure-safe molecule editor engine backing the WebAssembly bridge.
//!
//! Keeps all editor logic (sketcher state, molecular descriptors, SMILES/Molfile I/O,
//! and draw-command serialization) 100% safe and testable on native hosts via `cargo test`.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use solvmate_chem::{BondOrder, BondStereo, Element, Molecule, to_canonical_smiles};
use solvmate_sketcher::{
    Color, DrawCmd, EditorState, InputEvent, Key, RingTemplate, TextAlign, Tool, Vec2, render,
};

use crate::json::{push_f64, push_opt_str, push_str};

/// In-browser 2D molecule editor engine state.
#[derive(Debug, Default)]
pub struct WebEngine {
    pub editor: EditorState,
}

impl WebEngine {
    /// Creates an empty engine with the default single-bond sketcher tool.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Selects a sketcher tool from compact integer codes and returns updated sketcher JSON.
    pub fn set_tool(&mut self, kind: u32, param: u32) -> String {
        let Some(tool) = decode_tool(kind, param) else {
            return self.sketcher_json(Some(&format!("unknown tool code ({kind}, {param})")));
        };
        self.editor.set_tool(tool);
        self.sketcher_json(None)
    }

    /// Feeds a pointer move event into the sketcher and returns updated render JSON.
    pub fn pointer_move(&mut self, x: f64, y: f64) -> String {
        self.editor
            .handle(InputEvent::PointerMove { pos: Vec2::new(x, y) });
        self.sketcher_json(None)
    }

    /// Feeds a pointer down event into the sketcher and returns updated render JSON.
    pub fn pointer_down(&mut self, x: f64, y: f64, shift: bool) -> String {
        self.editor.handle(InputEvent::PointerDown {
            pos: Vec2::new(x, y),
            shift,
        });
        self.sketcher_json(None)
    }

    /// Feeds a pointer up event into the sketcher and returns updated render JSON.
    pub fn pointer_up(&mut self, x: f64, y: f64) -> String {
        self.editor
            .handle(InputEvent::PointerUp { pos: Vec2::new(x, y) });
        self.sketcher_json(None)
    }

    /// Feeds a keyboard event into the sketcher and returns updated render JSON.
    pub fn key_down(&mut self, code: u32, ctrl: bool, shift: bool) -> String {
        let key = match code {
            1 => Key::Delete,
            2 => Key::Backspace,
            3 => Key::Escape,
            other => match char::from_u32(other) {
                Some(ch) => Key::Char(ch),
                None => return self.sketcher_json(Some("invalid key code")),
            },
        };
        self.editor.handle(InputEvent::KeyDown { key, ctrl, shift });
        self.sketcher_json(None)
    }

    /// Undoes one sketcher action.
    pub fn undo(&mut self) -> String {
        self.editor.undo();
        self.sketcher_json(None)
    }

    /// Redoes one sketcher action.
    pub fn redo(&mut self) -> String {
        self.editor.redo();
        self.sketcher_json(None)
    }

    /// Clears the sketcher canvas (undoable).
    pub fn clear(&mut self) -> String {
        self.editor.clear();
        self.sketcher_json(None)
    }

    /// Loads a SMILES string into the 2D sketcher via the pure-Rust layout engine.
    pub fn load_smiles(&mut self, smiles: &str) -> String {
        match self.editor.load_smiles(smiles.trim()) {
            Ok(()) => self.sketcher_json(None),
            Err(e) => self.sketcher_json(Some(&e)),
        }
    }

    /// Loads an MDL V2000 Molfile into the 2D sketcher.
    pub fn load_molfile(&mut self, molfile: &str) -> String {
        match self.editor.load_molfile_v2000(molfile) {
            Ok(()) => self.sketcher_json(None),
            Err(e) => self.sketcher_json(Some(&e)),
        }
    }

    /// Exports the current drawing as an MDL V2000 Molfile.
    #[must_use]
    pub fn export_molfile(&self) -> String {
        self.editor.to_molfile_v2000("Solvmate3")
    }

    /// Serializes the current sketcher canvas, molecular properties, and [`DrawCmd`] list to JSON.
    #[must_use]
    pub fn sketcher_json(&self, err: Option<&str>) -> String {
        let mol = self.editor.to_molecule();
        let smiles = if mol.num_atoms() == 0 {
            String::new()
        } else {
            to_canonical_smiles(&mol)
        };
        let formula = hill_formula(&mol);
        let mw = mol.molecular_weight();
        let (hbd, hba) = hbond_counts(&mol);
        let cmds = render(&self.editor);

        let mut out = String::with_capacity(256 + cmds.len() * 64);
        out.push_str("{\"ok\":");
        out.push_str(if err.is_none() { "true" } else { "false" });
        out.push_str(",\"error\":");
        push_opt_str(&mut out, err);
        out.push_str(",\"smiles\":");
        push_str(&mut out, &smiles);
        out.push_str(",\"formula\":");
        push_str(&mut out, &formula);
        out.push_str(",\"mw\":");
        push_f64(&mut out, mw);
        let _ = write!(
            out,
            ",\"heavy_atoms\":{},\"bonds\":{},\"hbd\":{hbd},\"hba\":{hba},\"can_undo\":{},\"can_redo\":{},\"selected\":{}",
            self.editor.atom_count(),
            self.editor.bond_count(),
            self.editor.can_undo(),
            self.editor.can_redo(),
            self.editor.selected_count(),
        );

        // Bounding box of drawn atoms (or null when empty) for view centering / fit-to-canvas.
        out.push_str(",\"bounds\":");
        let atoms = self.editor.atoms();
        if atoms.is_empty() {
            out.push_str("null");
        } else {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for a in atoms {
                min_x = min_x.min(a.pos.x);
                min_y = min_y.min(a.pos.y);
                max_x = max_x.max(a.pos.x);
                max_y = max_y.max(a.pos.y);
            }
            out.push('[');
            push_f64(&mut out, min_x);
            out.push(',');
            push_f64(&mut out, min_y);
            out.push(',');
            push_f64(&mut out, max_x);
            out.push(',');
            push_f64(&mut out, max_y);
            out.push(']');
        }

        out.push_str(",\"cmds\":[");
        for (i, cmd) in cmds.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_draw_cmd(&mut out, cmd);
        }
        out.push_str("]}");
        out
    }
}

// --- Helpers ---

fn decode_tool(kind: u32, param: u32) -> Option<Tool> {
    match kind {
        0 => Some(Tool::Select),
        1 => match param {
            1 => Some(Tool::Bond(BondOrder::Single)),
            2 => Some(Tool::Bond(BondOrder::Double)),
            3 => Some(Tool::Bond(BondOrder::Triple)),
            _ => None,
        },
        2 => match param {
            1 => Some(Tool::StereoBond(BondStereo::Wedge)),
            2 => Some(Tool::StereoBond(BondStereo::Hash)),
            _ => None,
        },
        3 => match param {
            3 => Some(Tool::Ring(RingTemplate::Cyclopropane)),
            4 => Some(Tool::Ring(RingTemplate::Cyclobutane)),
            5 => Some(Tool::Ring(RingTemplate::Cyclopentane)),
            6 => Some(Tool::Ring(RingTemplate::Cyclohexane)),
            7 => Some(Tool::Ring(RingTemplate::Cycloheptane)),
            8 => Some(Tool::Ring(RingTemplate::Cyclooctane)),
            60 => Some(Tool::Ring(RingTemplate::Benzene)),
            _ => None,
        },
        4 => u8::try_from(param)
            .ok()
            .and_then(Element::from_atomic_number)
            .map(Tool::Atom),
        5 => Some(Tool::ChargePlus),
        6 => Some(Tool::ChargeMinus),
        7 => Some(Tool::Erase),
        _ => None,
    }
}

fn color_token(c: Color) -> &'static str {
    match c {
        Color::Bond => "bond",
        Color::AtomC => "C",
        Color::AtomN => "N",
        Color::AtomO => "O",
        Color::AtomS => "S",
        Color::AtomP => "P",
        Color::AtomHalogen => "hal",
        Color::AtomOther => "other",
        Color::Hover => "hover",
        Color::Selection => "sel",
        Color::Ghost => "ghost",
    }
}

fn align_token(a: TextAlign) -> &'static str {
    match a {
        TextAlign::Center => "center",
        TextAlign::Left => "left",
        TextAlign::Right => "right",
    }
}

#[allow(clippy::too_many_lines)]
fn push_draw_cmd(out: &mut String, cmd: &DrawCmd) {
    match cmd {
        DrawCmd::Line {
            x1,
            y1,
            x2,
            y2,
            width,
            color,
        } => {
            out.push_str("{\"t\":\"line\",\"x1\":");
            push_f64(out, *x1);
            out.push_str(",\"y1\":");
            push_f64(out, *y1);
            out.push_str(",\"x2\":");
            push_f64(out, *x2);
            out.push_str(",\"y2\":");
            push_f64(out, *y2);
            out.push_str(",\"w\":");
            push_f64(out, *width);
            out.push_str(",\"c\":");
            push_str(out, color_token(*color));
            out.push('}');
        }
        DrawCmd::Wedge {
            x1,
            y1,
            x2,
            y2,
            half_width,
            color,
        } => {
            out.push_str("{\"t\":\"wedge\",\"x1\":");
            push_f64(out, *x1);
            out.push_str(",\"y1\":");
            push_f64(out, *y1);
            out.push_str(",\"x2\":");
            push_f64(out, *x2);
            out.push_str(",\"y2\":");
            push_f64(out, *y2);
            out.push_str(",\"hw\":");
            push_f64(out, *half_width);
            out.push_str(",\"c\":");
            push_str(out, color_token(*color));
            out.push('}');
        }
        DrawCmd::HashWedge {
            x1,
            y1,
            x2,
            y2,
            half_width,
            steps,
            color,
        } => {
            out.push_str("{\"t\":\"hash\",\"x1\":");
            push_f64(out, *x1);
            out.push_str(",\"y1\":");
            push_f64(out, *y1);
            out.push_str(",\"x2\":");
            push_f64(out, *x2);
            out.push_str(",\"y2\":");
            push_f64(out, *y2);
            out.push_str(",\"hw\":");
            push_f64(out, *half_width);
            let _ = write!(out, ",\"steps\":{steps},\"c\":");
            push_str(out, color_token(*color));
            out.push('}');
        }
        DrawCmd::Circle {
            cx,
            cy,
            r,
            fill,
            stroke,
            width,
        } => {
            out.push_str("{\"t\":\"circle\",\"cx\":");
            push_f64(out, *cx);
            out.push_str(",\"cy\":");
            push_f64(out, *cy);
            out.push_str(",\"r\":");
            push_f64(out, *r);
            out.push_str(",\"fill\":");
            push_opt_str(out, fill.map(color_token));
            out.push_str(",\"stroke\":");
            push_opt_str(out, stroke.map(color_token));
            out.push_str(",\"w\":");
            push_f64(out, *width);
            out.push('}');
        }
        DrawCmd::Rect {
            x,
            y,
            w,
            h,
            fill,
            stroke,
            width,
        } => {
            out.push_str("{\"t\":\"rect\",\"x\":");
            push_f64(out, *x);
            out.push_str(",\"y\":");
            push_f64(out, *y);
            out.push_str(",\"w\":");
            push_f64(out, *w);
            out.push_str(",\"h\":");
            push_f64(out, *h);
            out.push_str(",\"fill\":");
            push_opt_str(out, fill.map(color_token));
            out.push_str(",\"stroke\":");
            push_opt_str(out, stroke.map(color_token));
            out.push_str(",\"lw\":");
            push_f64(out, *width);
            out.push('}');
        }
        DrawCmd::Text {
            x,
            y,
            text,
            size,
            align,
            color,
        } => {
            out.push_str("{\"t\":\"text\",\"x\":");
            push_f64(out, *x);
            out.push_str(",\"y\":");
            push_f64(out, *y);
            out.push_str(",\"text\":");
            push_str(out, text);
            out.push_str(",\"size\":");
            push_f64(out, *size);
            out.push_str(",\"align\":");
            push_str(out, align_token(*align));
            out.push_str(",\"c\":");
            push_str(out, color_token(*color));
            out.push('}');
        }
    }
}

/// Computes standard Hill-system molecular formula (C first, then H, then alphabetical).
fn hill_formula(mol: &Molecule) -> String {
    if mol.num_atoms() == 0 {
        return String::new();
    }
    let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut total_h = 0_usize;
    for a in &mol.atoms {
        if a.element == Element::H {
            total_h += 1;
        } else {
            *counts.entry(a.element.symbol()).or_insert(0) += 1;
            total_h += usize::from(a.implicit_hs);
        }
    }

    let mut formula = String::new();
    let has_c = counts.contains_key("C");
    if has_c {
        if let Some(c_cnt) = counts.remove("C") {
            push_elem_count(&mut formula, "C", c_cnt);
        }
        if total_h > 0 {
            push_elem_count(&mut formula, "H", total_h);
        }
    } else if total_h > 0 {
        *counts.entry("H").or_insert(0) += total_h;
    }
    for (sym, cnt) in counts {
        push_elem_count(&mut formula, sym, cnt);
    }
    formula
}

fn push_elem_count(out: &mut String, sym: &str, cnt: usize) {
    out.push_str(sym);
    if cnt > 1 {
        let _ = write!(out, "{cnt}");
    }
}

fn hbond_counts(mol: &Molecule) -> (usize, usize) {
    let mut hbd = 0_usize;
    let mut hba = 0_usize;
    for a in &mol.atoms {
        if a.is_hbond_donor {
            hbd += 1;
        }
        if a.is_hbond_acceptor {
            hba += 1;
        }
    }
    (hbd, hba)
}
