//! Display name sanitization (Unicode NFC, Letters/Numbers/space).

use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;

use crate::domain::protocol::MAX_NAME_LENGTH;

/// Hangul fillers are letters to Unicode but draw nothing, so a name of them looks empty.
const INVISIBLE_LETTERS: [char; 4] = ['\u{115F}', '\u{1160}', '\u{3164}', '\u{FFA0}'];

fn is_visible_letter_or_number(ch: char) -> bool {
    !INVISIBLE_LETTERS.contains(&ch)
        && matches!(
            get_general_category(ch),
            GeneralCategory::UppercaseLetter
                | GeneralCategory::LowercaseLetter
                | GeneralCategory::TitlecaseLetter
                | GeneralCategory::ModifierLetter
                | GeneralCategory::OtherLetter
                | GeneralCategory::DecimalNumber
                | GeneralCategory::LetterNumber
                | GeneralCategory::OtherNumber
        )
}

pub fn display_name(name: &str, seat: usize) -> String {
    let filtered: String = name
        .nfc()
        .filter(|&ch| ch == ' ' || is_visible_letter_or_number(ch))
        .collect();
    // Collapse runs of spaces to a single space and trim before slicing by code points.
    let collapsed = filtered
        .split(' ')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed: String = collapsed.chars().take(MAX_NAME_LENGTH).collect();
    if trimmed.is_empty() {
        format!("Player {}", seat + 1)
    } else {
        trimmed
    }
}
