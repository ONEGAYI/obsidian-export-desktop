use std::fmt;
use std::sync::LazyLock;

use pulldown_cmark::{Event, Parser};
use regex::Regex;

static OBSIDIAN_NOTE_LINK_RE: LazyLock<Regex> = LazyLock::new(|| {
    // Obsidian's table syntax escapes the alias pipe as `\|`. A backslash can
    // only enter the file part when paired with a non-pipe character (or at
    // end of input), so `\|` always lands in the separator group by structure
    // rather than by backtracking order.
    Regex::new(r"^(?P<file>(?:[^#|\\]|\\[^|]|\\$)+)??(#(?P<section>.*?))??(\\?\|(?P<label>.*?))??$")
        .unwrap()
});

// A table escapes both a literal pipe and the alias separator. For a
// formatted section, honor the parser's code/math spans before splitting.
fn split_section_alias(raw: &str) -> (&str, Option<&str>) {
    let prefix = "# ";
    let heading = format!("{prefix}{raw}");
    let spans: Vec<_> = Parser::new_ext(&heading, crate::markdown_parser_options())
        .into_offset_iter()
        .filter_map(|(event, span)| {
            matches!(
                event,
                Event::Code(_) | Event::InlineMath(_) | Event::DisplayMath(_)
            )
            .then_some(span)
        })
        .collect();

    for (at, _) in raw.match_indices('|') {
        if spans
            .iter()
            .any(|span| span.contains(&at.saturating_add(prefix.len())))
        {
            continue;
        }
        let (section, tail) = raw.split_at(at);
        return (
            section.strip_suffix('\\').unwrap_or(section),
            tail.strip_prefix('|'),
        );
    }
    (raw, None)
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
/// `ObsidianNoteReference` represents the structure of a `[[note]]` or `![[embed]]` reference.
pub struct ObsidianNoteReference<'a> {
    /// The file (note name or partial path) being referenced.
    /// This will be None in the case that the reference is to a section within the same document
    pub file: Option<&'a str>,
    /// If specific, a specific section/heading being referenced.
    pub section: Option<&'a str>,
    /// If specific, the custom label/text which was specified.
    pub label: Option<&'a str>,
}

#[derive(PartialEq, Eq)]
/// `RefParserState` enumerates all the possible parsing states [`RefParser`] may enter.
#[derive(Debug)]
pub enum RefParserState {
    NoState,
    ExpectSecondOpenBracket,
    ExpectRefText,
    ExpectRefTextOrCloseBracket,
    ExpectFinalCloseBracket,
    Resetting,
}

/// `RefType` indicates whether a note reference is a link (`[[note]]`) or embed (`![[embed]]`).
pub enum RefType {
    Link,
    Embed,
}

/// `RefParser` holds state which is used to parse Obsidian `WikiLinks` (`[[note]]`, `![[embed]]`).
pub struct RefParser {
    pub state: RefParserState,
    pub ref_type: Option<RefType>,
    // References sometimes come in through multiple events. One example of this is when notes
    // start with an underscore (_), presumably because this is also the literal which starts
    // italic and bold text.
    //
    // ref_text concatenates the values from these partial events so that there's a fully-formed
    // string to work with by the time the final `]]` is encountered.
    pub ref_text: String,
}

impl RefParser {
    pub const fn new() -> Self {
        Self {
            state: RefParserState::NoState,
            ref_type: None,
            ref_text: String::new(),
        }
    }

    pub const fn transition(&mut self, new_state: RefParserState) {
        self.state = new_state;
    }

    pub fn reset(&mut self) {
        self.state = RefParserState::NoState;
        self.ref_type = None;
        self.ref_text.clear();
    }
}

impl ObsidianNoteReference<'_> {
    pub fn from_str(text: &str) -> ObsidianNoteReference<'_> {
        // Unmatchable input (e.g. a newline after `#`, where the section group
        // cannot span the line break) falls back to the whole-text label below,
        // the same path as other degenerate inputs: this runs inside rayon
        // workers and must never panic.
        let Some(captures) = OBSIDIAN_NOTE_LINK_RE.captures(text) else {
            return ObsidianNoteReference {
                file: None,
                section: None,
                label: Some(text),
            };
        };
        // Empty captures (e.g. `note|` or `Note#`) are treated the same as the
        // component being absent.
        let file = captures
            .name("file")
            .map(|v| v.as_str().trim())
            .filter(|v| !v.is_empty());
        let (section, label) = match (captures.name("section"), captures.name("label")) {
            (Some(captured), Some(_)) if captured.as_str().contains(['`', '$']) => {
                let raw = text
                    .get(captured.start()..)
                    .expect("valid capture boundary");
                let (section, label) = split_section_alias(raw);
                (Some(section), label)
            }
            (section, label) => (section.map(|v| v.as_str()), label.map(|v| v.as_str())),
        };
        let section = section.map(str::trim).filter(|v| !v.is_empty());
        let label = label.filter(|v| !v.is_empty());

        // Degenerate inputs like `#` or `|` leave every component empty. Keep the raw
        // text as the label so that rendering the reference can never fail.
        let (file, label, section) = match (file, label, section) {
            (None, None, None) => (None, Some(text), None),
            components => components,
        };

        ObsidianNoteReference {
            file,
            section,
            label,
        }
    }

    pub fn display(&self) -> String {
        format!("{self}")
    }
}

impl fmt::Display for ObsidianNoteReference<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let label = if let Some(label) = self.label {
            label.to_owned()
        } else {
            match (self.file, self.section) {
                (Some(file), Some(section)) => format!("{file} > {section}"),
                (Some(file), None) => file.to_owned(),
                (None, Some(section)) => section.to_owned(),
                _ => return Err(fmt::Error),
            }
        };
        write!(f, "{label}")
    }
}

#[cfg(test)]
mod tests {
    use rstest::rstest;

    use super::*;

    #[rstest]
    #[case("Just a note", Some("Just a note"), None, None)]
    #[case("A note?", Some("A note?"), None, None)]
    #[case("Note#with heading", Some("Note"), None, Some("with heading"))]
    #[case("Note#Heading|Label", Some("Note"), Some("Label"), Some("Heading"))]
    #[case("#Heading|Label", None, Some("Label"), Some("Heading"))]
    // Inside Markdown tables the alias pipe must be escaped as `\|`; Obsidian
    // parses it exactly like a plain separator there, backslash consumed.
    #[case("Note\\|Label", Some("Note"), Some("Label"), None)]
    #[case("Note#Heading\\|Label", Some("Note"), Some("Label"), Some("Heading"))]
    #[case("#Heading\\|Label", None, Some("Label"), Some("Heading"))]
    #[case("note\\|", Some("note"), None, None)]
    #[case("\\|label", None, Some("label"), None)]
    // The label keeps any further `\|` verbatim: only the first (escaped)
    // pipe acts as the separator, unescaping label innards is out of scope.
    #[case("a\\|b\\|c", Some("a"), Some("b\\|c"), None)]
    // Degenerate inputs commonly produced by templates. These must never panic.
    #[case("note|", Some("note"), None, None)]
    #[case("Note#", Some("Note"), None, None)]
    #[case("#Heading|", None, None, Some("Heading"))]
    #[case("#", None, Some("#"), None)]
    #[case("|", None, Some("|"), None)]
    #[case("|label", None, Some("label"), None)]
    // Inputs containing a newline: the pipeline cannot produce them (the
    // verbatim literal is a source byte slice and SoftBreak resets the state
    // machine), but from_str must never panic regardless.
    // Without `#`/`|` the newline is simply captured by the file group.
    #[case("a\nb", Some("a\nb"), None, None)]
    // A newline after `#` makes the whole regex fail to match (`.` does not
    // span `\n`): fall back to the whole-text label.
    #[case("a#b\nc", None, Some("a#b\nc"), None)]
    fn parse_note_refs_from_strings(
        #[case] input: &str,
        #[case] expected_file: Option<&str>,
        #[case] expected_label: Option<&str>,
        #[case] expected_section: Option<&str>,
    ) {
        assert_eq!(
            ObsidianNoteReference::from_str(input),
            ObsidianNoteReference {
                file: expected_file,
                label: expected_label,
                section: expected_section,
            }
        );
    }

    #[rstest]
    #[case(Some("Note"), None, None, "Note")]
    #[case(Some("Note"), None, Some("Heading"), "Note > Heading")]
    #[case(None, None, Some("Heading"), "Heading")]
    #[case(Some("Note"), Some("Label"), Some("Heading"), "Label")]
    #[case(None, Some("Label"), Some("Heading"), "Label")]
    fn test_display_of_note_refs(
        #[case] file: Option<&str>,
        #[case] label: Option<&str>,
        #[case] section: Option<&str>,
        #[case] expected: &str,
    ) {
        assert_eq!(
            expected,
            ObsidianNoteReference {
                file,
                section,
                label,
            }
            .display()
        );
    }

    #[test]
    fn test_display_error_case() {
        use std::fmt::Write;

        let reference = ObsidianNoteReference {
            file: None,
            label: None,
            section: None,
        };

        let mut output = String::new();
        let result = write!(&mut output, "{reference}");

        assert!(
            result.is_err(),
            "Expected fmt::Error for reference with no file, label, or section"
        );
    }
}
