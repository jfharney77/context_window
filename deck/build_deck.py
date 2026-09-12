#!/usr/bin/env python3
"""
Build context_visualizer_deck.pptx from scratch using python-pptx.
Run: python3 build_deck.py
Requires: pip install python-pptx
"""

from pptx import Presentation
from pptx.util import Inches, Pt, Emu
from pptx.enum.text import PP_ALIGN
from pptx.dml.color import RGBColor
from pptx.util import Inches, Pt
import sys

# ── Palette ────────────────────────────────────────────────────────────────
BG_DARK   = RGBColor(0x0D, 0x11, 0x17)   # near-black
ACCENT    = RGBColor(0x4A, 0x9E, 0xFF)   # bright blue
WHITE     = RGBColor(0xFF, 0xFF, 0xFF)
GRAY      = RGBColor(0xB0, 0xB8, 0xC8)
HIGHLIGHT = RGBColor(0xFF, 0xC0, 0x40)   # amber for emphasis
GREEN     = RGBColor(0x3D, 0xD6, 0x8C)

# ── Slide dimensions: 16:9 ─────────────────────────────────────────────────
W = Inches(13.333)
H = Inches(7.5)

OUT = "context_visualizer_deck.pptx"


def new_prs() -> Presentation:
    prs = Presentation()
    prs.slide_width  = W
    prs.slide_height = H
    return prs


def blank_layout(prs):
    return prs.slide_layouts[6]  # completely blank


def add_bg(slide, color: RGBColor = BG_DARK):
    """Fill slide background with a solid colour."""
    fill = slide.background.fill
    fill.solid()
    fill.fore_color.rgb = color


def txbox(slide, text, left, top, width, height,
          size=Pt(20), bold=False, color=WHITE, align=PP_ALIGN.LEFT,
          italic=False):
    """Add a text-box to a slide and return the frame."""
    tb = slide.shapes.add_textbox(left, top, width, height)
    tf = tb.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
    p.alignment = align
    run = p.add_run()
    run.text = text
    run.font.size = size
    run.font.bold = bold
    run.font.italic = italic
    run.font.color.rgb = color
    return tf


def add_rule(slide, left, top, width, thickness=Pt(2), color=ACCENT):
    """Thin horizontal rule (coloured rectangle)."""
    slide.shapes.add_shape(
        1,  # MSO_SHAPE_TYPE.RECTANGLE
        left, top, width, int(thickness)
    ).fill.solid()
    slide.shapes[-1].fill.fore_color.rgb = color
    slide.shapes[-1].line.fill.background()


def bullet_frame(slide, items, left, top, width, height,
                 size=Pt(18), color=WHITE, bullet_color=ACCENT):
    """Multi-line bulleted text box."""
    tb = slide.shapes.add_textbox(left, top, width, height)
    tf = tb.text_frame
    tf.word_wrap = True
    for i, item in enumerate(items):
        if i == 0:
            p = tf.paragraphs[0]
        else:
            p = tf.add_paragraph()
        p.level = 0
        run = p.add_run()
        run.text = f"• {item}"
        run.font.size = size
        run.font.color.rgb = color
    return tf


def title_sub(slide, title, subtitle=None):
    """Common header: big title + optional subtitle line."""
    txbox(slide, title,
          Inches(0.6), Inches(0.25), Inches(12), Inches(1.1),
          size=Pt(36), bold=True, color=WHITE)
    add_rule(slide, Inches(0.6), Inches(1.3), Inches(12.1))
    if subtitle:
        txbox(slide, subtitle,
              Inches(0.6), Inches(1.35), Inches(12), Inches(0.7),
              size=Pt(20), color=GRAY, italic=True)


# ── Slide builders ─────────────────────────────────────────────────────────

def slide_01_title(prs):
    """1. Title slide."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)

    # Big centred title
    txbox(slide, "Context Visualizer",
          Inches(0.6), Inches(1.6), Inches(12.1), Inches(1.4),
          size=Pt(54), bold=True, color=WHITE, align=PP_ALIGN.CENTER)

    txbox(slide, "See what's in your agent's context window.",
          Inches(0.6), Inches(3.0), Inches(12.1), Inches(0.9),
          size=Pt(28), color=ACCENT, align=PP_ALIGN.CENTER)

    add_rule(slide, Inches(2.5), Inches(3.95), Inches(8.3))

    txbox(slide, "For engineers building LangGraph (or any) LLM agents",
          Inches(0.6), Inches(4.1), Inches(12.1), Inches(0.6),
          size=Pt(18), color=GRAY, align=PP_ALIGN.CENTER)

    txbox(slide, "~10 slides · ~8 min",
          Inches(0.6), Inches(6.7), Inches(12.1), Inches(0.5),
          size=Pt(14), color=GRAY, align=PP_ALIGN.CENTER)


def slide_02_problem(prs):
    """2. The problem."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "The Problem", "Agent context is an opaque blob.")

    bullets = [
        "You don't know what's actually stuffed into each API call.",
        "Hard to split token usage by segment (system prompt vs. history vs. tools).",
        "Runaway context = runaway cost — and you can't fix what you can't see.",
        "Prompt-caching prefixes are invisible without a dedicated view.",
        "Debugging a misbehaving agent often means staring at raw JSON.",
    ]
    bullet_frame(slide, bullets,
                 Inches(0.7), Inches(2.0), Inches(11.9), Inches(4.8),
                 size=Pt(20))

    # Right-side callout box
    cb = slide.shapes.add_shape(1,
        Inches(8.8), Inches(2.1), Inches(4.0), Inches(1.5))
    cb.fill.solid()
    cb.fill.fore_color.rgb = RGBColor(0x1A, 0x22, 0x2F)
    cb.line.color.rgb = ACCENT
    txbox(slide, '{ "messages": [ … ] }\n128 k tokens — where did they go?',
          Inches(8.9), Inches(2.15), Inches(3.8), Inches(1.4),
          size=Pt(14), color=HIGHLIGHT)


def slide_03_what(prs):
    """3. What it is."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "What It Is",
              "A web viewer for your agent's context window snapshot.")

    bullets = [
        "Reads a state.json snapshot written by your instrumented agent.",
        "Shows a segment breakdown — system, history, tool definitions, results, …",
        "Exact token counts per segment, configurable model tokenizer.",
        "Drill into any segment to inspect raw content.",
        "Multi-viewer mode for comparing two snapshots side-by-side.",
        "Pure local viewer — no data leaves your machine.",
    ]
    bullet_frame(slide, bullets,
                 Inches(0.7), Inches(2.0), Inches(7.8), Inches(4.5),
                 size=Pt(19))

    # Placeholder diagram box (right)
    db = slide.shapes.add_shape(1,
        Inches(8.9), Inches(1.9), Inches(4.0), Inches(5.0))
    db.fill.solid()
    db.fill.fore_color.rgb = RGBColor(0x12, 0x1A, 0x26)
    db.line.color.rgb = GRAY
    txbox(slide, "[Segment breakdown screenshot]",
          Inches(9.0), Inches(3.1), Inches(3.8), Inches(0.8),
          size=Pt(13), color=GRAY, italic=True, align=PP_ALIGN.CENTER)


def slide_04_instrumentation(prs):
    """4. How instrumentation works."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Instrumentation",
              "cv_export.py writes state.json from any LangGraph agent.")

    # Flow diagram (text-art boxes + arrows)
    boxes = [
        (Inches(0.5),  "LangGraph\nAgent"),
        (Inches(3.4),  "cv_export.py"),
        (Inches(6.3),  "state.json"),
        (Inches(9.2),  "Context\nVisualizer"),
    ]
    bw, bh = Inches(2.5), Inches(1.1)
    by = Inches(2.8)
    for bx, label in boxes:
        rect = slide.shapes.add_shape(1, bx, by, bw, bh)
        rect.fill.solid()
        rect.fill.fore_color.rgb = RGBColor(0x1A, 0x22, 0x2F)
        rect.line.color.rgb = ACCENT
        txbox(slide, label, bx, by + Inches(0.1), bw, bh,
              size=Pt(15), bold=True, color=WHITE, align=PP_ALIGN.CENTER)

    # Arrows between boxes
    arrow_y = by + Inches(0.5)
    for ax in [Inches(3.05), Inches(5.95), Inches(8.85)]:
        slide.shapes.add_shape(1, ax, arrow_y - Inches(0.05),
                               Inches(0.3), Inches(0.12)
                               ).fill.solid()
        slide.shapes[-1].fill.fore_color.rgb = ACCENT
        slide.shapes[-1].line.fill.background()

    bullets = [
        "Import cv_export and call cv_export(state) at the end of your graph node.",
        "The /langgraph-cv skill wires this into any existing LangGraph agent.",
        "Output is a single state.json — drop it into the viewer and explore.",
        "No external dependencies beyond the standard LangChain/LangGraph stack.",
    ]
    bullet_frame(slide, bullets,
                 Inches(0.7), Inches(4.3), Inches(11.9), Inches(2.8),
                 size=Pt(18))


def slide_05_architecture(prs):
    """5. Architecture."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Architecture",
              "FastAPI backend + React/Vite frontend, both local.")

    # Two columns
    # Backend
    bc = slide.shapes.add_shape(1, Inches(0.5), Inches(1.9), Inches(5.8), Inches(4.9))
    bc.fill.solid()
    bc.fill.fore_color.rgb = RGBColor(0x0F, 0x1A, 0x26)
    bc.line.color.rgb = ACCENT
    txbox(slide, "Backend  (backend/  · port 8000)",
          Inches(0.6), Inches(2.0), Inches(5.6), Inches(0.5),
          size=Pt(16), bold=True, color=ACCENT)
    b_items = [
        "FastAPI — serves snapshot + tokenization API",
        "POST /api/load_state — parses state.json",
        "GET  /api/segment_summary — token counts",
        "POST /api/export_* — Gist, Notion, Slack",
        "tiktoken — accurate token counting",
    ]
    bullet_frame(slide, b_items,
                 Inches(0.65), Inches(2.55), Inches(5.5), Inches(3.8),
                 size=Pt(15), color=GRAY)

    # Frontend
    fc = slide.shapes.add_shape(1, Inches(6.9), Inches(1.9), Inches(5.9), Inches(4.9))
    fc.fill.solid()
    fc.fill.fore_color.rgb = RGBColor(0x0F, 0x1A, 0x26)
    fc.line.color.rgb = GREEN
    txbox(slide, "Frontend  (frontend/  · port 5173)",
          Inches(7.0), Inches(2.0), Inches(5.7), Inches(0.5),
          size=Pt(16), bold=True, color=GREEN)
    f_items = [
        "React + Vite — fast dev-server & HMR",
        "Segment composition pie/bar charts",
        "Per-segment token count panels",
        "Raw-token drill-in for any segment",
        "Multi-viewer: compare N snapshots",
    ]
    bullet_frame(slide, f_items,
                 Inches(7.05), Inches(2.55), Inches(5.65), Inches(3.8),
                 size=Pt(15), color=GRAY)


def slide_06_key_views(prs):
    """6. Key views."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Key Views",
              "Three core panels + multi-viewer workspace.")

    views = [
        ("Segment Composition",
         "Pie / bar breakdown of every named segment.\nInstant visual of where tokens live."),
        ("Per-Segment Token Counts",
         "Exact counts per segment, sorted by size.\nContext-fill % bar shows model headroom."),
        ("Raw-Token Drill-In",
         "Click any segment to see its decoded tokens.\nGreat for finding padding, repetition, bloat."),
        ("Multi-Viewer",
         "Load N snapshots in a workspace.\nCompare before/after a prompt change side-by-side."),
    ]

    col_w = Inches(2.95)
    for i, (title, body) in enumerate(views):
        cx = Inches(0.5) + i * (col_w + Inches(0.15))
        card = slide.shapes.add_shape(1, cx, Inches(1.9), col_w, Inches(4.9))
        card.fill.solid()
        card.fill.fore_color.rgb = RGBColor(0x12, 0x1C, 0x2A)
        card.line.color.rgb = ACCENT
        txbox(slide, title, cx + Inches(0.1), Inches(2.0),
              col_w - Inches(0.2), Inches(0.55),
              size=Pt(15), bold=True, color=ACCENT)
        txbox(slide, body, cx + Inches(0.1), Inches(2.6),
              col_w - Inches(0.2), Inches(3.9),
              size=Pt(13), color=GRAY)


def slide_07_why(prs):
    """7. Why it matters."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Why It Matters",
              "What you can actually fix once you can see the context.")

    rows = [
        ("Context Bloat",    HIGHLIGHT,
         "Identify which segment is eating tokens — trim system prompts, prune history."),
        ("Prompt Caching",   GREEN,
         "Verify your cache prefix is stable; a single field change can bust the entire cache."),
        ("Runaway Cost",     RGBColor(0xFF, 0x6B, 0x6B),
         "Correlate token counts with API spend; catch expensive tool-output expansions early."),
        ("Agent Debugging",  ACCENT,
         "See exactly what context the model had when it made a bad decision."),
    ]

    for i, (label, color, desc) in enumerate(rows):
        ry = Inches(2.1) + i * Inches(1.15)
        dot = slide.shapes.add_shape(1, Inches(0.55), ry + Inches(0.15),
                                     Inches(0.25), Inches(0.25))
        dot.fill.solid()
        dot.fill.fore_color.rgb = color
        dot.line.fill.background()
        txbox(slide, label, Inches(0.9), ry, Inches(2.5), Inches(0.55),
              size=Pt(18), bold=True, color=color)
        txbox(slide, desc, Inches(3.5), ry, Inches(9.4), Inches(0.9),
              size=Pt(17), color=WHITE)


def slide_08_demo(prs):
    """8. Demo."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Demo",
              "Load sample_state.json and walk a real breakdown.")

    steps = [
        "1.  Start the backend:  uvicorn main:app --reload  (port 8000)",
        "2.  Start the frontend: npm run dev  (port 5173)",
        "3.  Click «Load state.json» → pick sample_state.json",
        "4.  Observe the segment bar — system prompt vs. conversation history",
        "5.  Click the heaviest segment to drill into its raw tokens",
        "6.  Open Multi-Viewer → add a second snapshot → compare",
    ]
    bullet_frame(slide, [s for s in steps],
                 Inches(0.7), Inches(1.9), Inches(8.8), Inches(4.8),
                 size=Pt(18))

    # Screenshot placeholder
    ph = slide.shapes.add_shape(1, Inches(9.5), Inches(1.9), Inches(3.4), Inches(4.8))
    ph.fill.solid()
    ph.fill.fore_color.rgb = RGBColor(0x12, 0x1C, 0x2A)
    ph.line.color.rgb = GRAY
    txbox(slide, "[Token drill-in panel screenshot]",
          Inches(9.55), Inches(3.7), Inches(3.3), Inches(0.8),
          size=Pt(12), color=GRAY, italic=True, align=PP_ALIGN.CENTER)


def slide_09_security(prs):
    """9. Security / hardening."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Security / Hardening",
              "See SECURITY_AUDIT_SPEC.md — local-only viewer by design.")

    bullets = [
        "Local-only by default — backend binds to 127.0.0.1, not 0.0.0.0.",
        "No user accounts, sessions, or persistent storage on the server.",
        "Export endpoints (Gist, Notion, Slack) are proxy-only; tokens/URLs never persisted.",
        "Rate-limiting + CORS headers enforced on all API routes.",
        "SECURITY_AUDIT_SPEC.md documents the full threat model and planned hardening.",
        "Recommendation: never expose the backend port outside localhost.",
    ]
    bullet_frame(slide, bullets,
                 Inches(0.7), Inches(2.0), Inches(11.9), Inches(4.5),
                 size=Pt(19))

    # Security badge
    badge = slide.shapes.add_shape(1,
        Inches(9.8), Inches(5.4), Inches(3.0), Inches(0.7))
    badge.fill.solid()
    badge.fill.fore_color.rgb = RGBColor(0x1A, 0x2A, 0x1A)
    badge.line.color.rgb = GREEN
    txbox(slide, "Local-only · No egress · No persistence",
          Inches(9.85), Inches(5.45), Inches(2.9), Inches(0.6),
          size=Pt(13), color=GREEN, align=PP_ALIGN.CENTER)


def slide_10_closing(prs):
    """10. Closing — how to run + MANUAL.md link."""
    slide = prs.slides.add_slide(blank_layout(prs))
    add_bg(slide)
    title_sub(slide, "Getting Started",
              "Spin it up in two commands; MANUAL.md has everything else.")

    # Code block style box
    cb = slide.shapes.add_shape(1,
        Inches(0.6), Inches(1.9), Inches(12.1), Inches(1.8))
    cb.fill.solid()
    cb.fill.fore_color.rgb = RGBColor(0x08, 0x0E, 0x14)
    cb.line.color.rgb = ACCENT
    txbox(slide,
          "# Backend\n"
          "cd backend && uvicorn main:app --reload --host 127.0.0.1 --port 8000\n\n"
          "# Frontend\n"
          "cd frontend && npm install && npm run dev",
          Inches(0.75), Inches(1.95), Inches(11.8), Inches(1.7),
          size=Pt(14), color=GREEN)

    links = [
        ("MANUAL.md",            "Full usage guide — all panels, keyboard shortcuts, export flows."),
        ("cv_export.py",         "Drop-in instrumentation for any LangGraph agent."),
        ("MULTI_VIEWER_SPEC.md", "Design spec for the N-panel comparison workspace."),
        ("SECURITY_AUDIT_SPEC.md","Threat model and hardening checklist."),
    ]
    for i, (name, desc) in enumerate(links):
        ly = Inches(3.85) + i * Inches(0.72)
        txbox(slide, name, Inches(0.7), ly, Inches(3.2), Inches(0.6),
              size=Pt(17), bold=True, color=ACCENT)
        txbox(slide, desc, Inches(4.0), ly, Inches(9.0), Inches(0.6),
              size=Pt(16), color=GRAY)

    txbox(slide,
          "Instrument your agent → load state.json → see where every token goes.",
          Inches(0.6), Inches(6.9), Inches(12.1), Inches(0.5),
          size=Pt(16), italic=True, color=HIGHLIGHT, align=PP_ALIGN.CENTER)


# ── Main ───────────────────────────────────────────────────────────────────

def build():
    prs = new_prs()

    slide_01_title(prs)
    slide_02_problem(prs)
    slide_03_what(prs)
    slide_04_instrumentation(prs)
    slide_05_architecture(prs)
    slide_06_key_views(prs)
    slide_07_why(prs)
    slide_08_demo(prs)
    slide_09_security(prs)
    slide_10_closing(prs)

    prs.save(OUT)
    print(f"Saved {OUT}  ({len(prs.slides)} slides)")


if __name__ == "__main__":
    build()
