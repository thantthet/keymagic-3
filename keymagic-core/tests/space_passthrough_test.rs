//! Space and control keys that no rule matches are passed to the app, never eaten
//! (KeyMagic 2 behaviour), regardless of the EAT_ALL_UNUSED_KEYS option.

mod common;

use common::engine_helpers::*;
use keymagic_core::engine::ActionType;
use keymagic_core::VirtualKey;

fn engine_with_eat(eat: bool) -> keymagic_core::KeyMagicEngine {
    let kms = format!(
        "/*\n@EAT_ALL_UNUSED_KEYS = \"{}\"\n*/\n\"k\" => \"က\"\n\"a\" => \"ာ\"\n",
        if eat { "TRUE" } else { "FALSE" }
    );
    create_engine(&kms).unwrap()
}

#[test]
fn unmatched_space_passes_through_with_eat_on() {
    let mut engine = engine_with_eat(true);
    process_char(&mut engine, 'k').unwrap();

    let output = process_key(&mut engine, key_input_vk_char(VirtualKey::Space, ' ')).unwrap();
    assert!(
        !output.is_processed,
        "space must reach the app even when eating unused keys"
    );
    assert_eq!(output.action, ActionType::None);
    // Tracked so later rules see the word break
    assert_eq!(output.composing_text, "က ");
}

#[test]
fn unmatched_space_passes_through_with_eat_off() {
    let mut engine = engine_with_eat(false);
    process_char(&mut engine, 'k').unwrap();

    let output = process_key(&mut engine, key_input_vk_char(VirtualKey::Space, ' ')).unwrap();
    assert!(!output.is_processed);
    assert_eq!(output.action, ActionType::None);
    assert_eq!(output.composing_text, "က ");
}

#[test]
fn printable_unmatched_key_is_still_eaten() {
    let mut engine = engine_with_eat(true);
    let output = process_char(&mut engine, 'z').unwrap();
    assert!(
        output.is_processed,
        "unmapped printable keys are still eaten"
    );
    assert_eq!(output.action, ActionType::None);
    assert_eq!(output.composing_text, "");
}

#[test]
fn control_characters_pass_through_untracked() {
    let mut engine = engine_with_eat(true);
    process_char(&mut engine, 'k').unwrap();

    let output = process_key(&mut engine, key_input_vk_char(VirtualKey::Tab, '\t')).unwrap();
    assert!(!output.is_processed);
    assert_eq!(output.action, ActionType::None);
    assert_eq!(output.composing_text, "က");
}

#[test]
fn rule_for_space_still_applies() {
    let mut engine = create_engine(
        "/*\n@EAT_ALL_UNUSED_KEYS = \"TRUE\"\n*/\n\"k\" => \"က\"\n\"က \" => \"ကက\"\n",
    )
    .unwrap();
    process_char(&mut engine, 'k').unwrap();

    let output = process_key(&mut engine, key_input_vk_char(VirtualKey::Space, ' ')).unwrap();
    assert!(output.is_processed, "a matching rule still handles space");
    assert_eq!(output.composing_text, "ကက");
}
