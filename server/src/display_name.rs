//! Display name sanitization matching `server/display-name.ts` (Unicode NFC, Letters/Numbers/space).

use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;

use crate::protocol::MAX_NAME_LENGTH;

fn is_letter_or_number(ch: char) -> bool {
    matches!(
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
        .filter(|&ch| ch == ' ' || is_letter_or_number(ch))
        .collect();
    // Collapse runs of spaces to a single space and trim before slicing by code points.
    let collapsed = filtered.split(' ').filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    let trimmed: String = collapsed.chars().take(MAX_NAME_LENGTH).collect();
    if trimmed.is_empty() {
        format!("Player {}", seat + 1)
    } else {
        trimmed
    }
}
