//! Shared GitHub-style heading fragments for export and link checking.

use std::sync::LazyLock;

use regex::Regex;

// The same general categories used by the former heading slugger. Connector
// punctuation (including underscores), decimal digits and combining marks
// remain in unmatched text.
static FILTERED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"[\p{No}\p{Pe}\p{Pf}\p{Pi}\p{Ps}\p{Po}\p{Pd}",
        r"\p{S}\p{Cc}\p{Co}\p{Cf}\p{Cn}\p{Z}]+"
    ))
    .expect("valid heading categories")
});

/// A section fragment without a duplicate-heading suffix.
pub fn format_anchor(heading: &str) -> String {
    let lowercase = heading.trim().to_lowercase();
    let mut slug = String::with_capacity(lowercase.len());
    let mut cursor = 0;

    for span in FILTERED.find_iter(&lowercase) {
        let unmatched = lowercase
            .get(cursor..span.start())
            .expect("regex spans are ordered UTF-8 boundaries");
        append_text(&mut slug, unmatched);
        for ch in span.as_str().chars() {
            match ch {
                ' ' | '-' => slug.push('-'),
                ch if ch.is_alphabetic() => slug.push(ch),
                _ => {}
            }
        }
        cursor = span.end();
    }
    let tail = lowercase.get(cursor..).expect("valid regex boundary");
    append_text(&mut slug, tail);
    slug
}

fn append_text(slug: &mut String, text: &str) {
    slug.extend(
        text.chars()
            .map(|ch| if ch.is_whitespace() { '-' } else { ch }),
    );
}
