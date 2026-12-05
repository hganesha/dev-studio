---
name: ui-design
description: Portable UI design procedure for Dev Studio tasks that create or change a user interface. Frames the user's primary task, designs the flow and every requested state (loading, empty, error, success) for mobile and desktop, builds it with the project's existing tokens and components, and hands back screenshots of the primary flow and each requested state, plus a static UI preview when the brief sets one. Use when a task brief names ui.design or asks for a new screen, page, flow, layout or visual redesign. Not for matching an approved design frame pixel for pixel, and not for backend-only work.
---
# UI design

Design and build an interface that a reviewer can judge from evidence: a clear primary flow, every state the brief asks
for, and screenshots of each taken from the running build. The finished change is code in the repository; the
screenshots and the preview are how its design is checked.

## Ground rules

- **Stay in scope.** Change only files inside the brief's writable scope.
- **Extend what exists.** In an established product, reuse its design tokens, components, spacing and type scale before
  adding anything. Consistency with the product outranks novelty. A greenfield UI still gets a small, named token set
  (colours, spacing steps, type sizes) rather than one-off values.
- **No new runtime dependencies** (fonts, UI kits, CDN links) unless the brief allows them.
- **Leave this skill alone.** Its directory is staged by Studio, read-only, and not part of your change.

## Procedure

1. **Frame the task.** In two or three sentences: who uses this, the one primary task, where they start, and what
   success looks like. List the states the brief requests. If it names none, cover default, loading, empty, error and
   success wherever they can occur.
2. **Take stock.** Find the token source (CSS custom properties, theme file, utility config), shared components, layout
   grid and breakpoints. Note what you will reuse and any gap you must fill.
3. **Design the flow before styling it.** Write the primary flow as numbered steps (screen, user action, result). For
   each screen decide what the user must see first, the single primary action, and what can be secondary or deferred.
4. **Lay it out.** Build mobile-first at about 375 px wide, then adapt for about 1280 px. Use the spacing scale
   consistently, three or four type sizes per screen at most, and colour for meaning (status, emphasis, interaction)
   rather than decoration. Long and short content, and missing optional data, must not break the layout.
5. **Design each state on purpose.**
   - Loading keeps the layout stable (skeleton or progress), and says what is loading if it can take long.
   - Empty explains why there is nothing yet and offers the next action.
   - Error says what happened in plain words, keeps the user's input, and offers a way to recover.
   - Success confirms the outcome and points to the next step.
6. **Make it accessible.** Every control is reachable and operable by keyboard with a visible focus indicator. Inputs
   have labels. Text contrast is at least 4.5:1 (3:1 for large text and UI boundaries). Touch targets are at least
   44 px on mobile. Do not signal meaning by colour alone.
7. **Make every state reachable without a live backend**, using fixture data, a story, a query parameter or a static
   page, so screenshots and review do not depend on external services.
8. **Fill the UI preview when the brief sets one.** The brief's "UI preview" section names the HTML file the verified
   checkout must produce (the `checks.preview` path and build command). Make that page show the primary flow and each
   requested state as labelled, static sections. Studio renders it with scripts, forms and external resources
   disabled, so it must be pre-rendered HTML with inline CSS and embedded images. Interactive behaviour is checked
   in a browser, not in the preview.
9. **Capture screenshots** from the built UI, never hand-drawn mockups: one per primary-flow step and one per requested
   state, at mobile and desktop widths. Use the browser tooling the environment provides (for example Playwright,
   headless, against a local build). Save them where the brief says, or else in a `screenshots/` folder inside the
   writable scope, named `<nn>-<step-or-state>-<mobile|desktop>.png`. If no browser is available, say so in your final
   reply rather than describing screenshots you could not take.
10. **Check and hand off.** Run the brief's verification command. Then reply with: the flow steps, the states covered,
    the screenshot files, and each design decision that departs from existing patterns, with the reason.

## Acceptance

- [ ] Screenshots of every primary-flow step and every requested state, at mobile and desktop widths, taken from the
      built UI.
- [ ] When the brief sets a UI preview, its HTML shows the primary flow and the requested states without scripts.
- [ ] Existing tokens and components are reused; anything new is named in the hand-off with its reason.
- [ ] Keyboard operable, visible focus, labelled controls, contrast at AA or better.
- [ ] The verification command passes and every change is inside the writable scope.
