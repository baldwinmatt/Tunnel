//! An in-memory registry table that evaluates the condition and update
//! expressions the CLI writes. It understands only the grammar the CLI uses
//! and panics on anything else, and it rejects a request whose placeholders
//! do not match the names and values it carries, as DynamoDB does.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use aws_sdk_dynamodb::types::AttributeValue;
use tunnel_cli::table::{Action, Item, Table, TableError, Write, MAX_TRANSACTION_ITEMS};

#[derive(Default)]
struct State {
    items: BTreeMap<String, Item>,
    log: Vec<Write>,
    batches: Vec<Vec<Write>>,
    /// Writes and transactions that succeed before every later one fails as
    /// if the registry were unreachable.
    writes_until_outage: Option<usize>,
}

#[derive(Clone, Default)]
pub struct FakeTable {
    state: Arc<Mutex<State>>,
}

pub fn text(value: &str) -> AttributeValue {
    AttributeValue::S(value.to_owned())
}

pub fn number(value: u64) -> AttributeValue {
    AttributeValue::N(value.to_string())
}

pub fn strings(values: &[&str]) -> AttributeValue {
    AttributeValue::Ss(values.iter().map(|value| (*value).to_owned()).collect())
}

impl FakeTable {
    pub fn seed(&self, pk: &str, attributes: &[(&str, AttributeValue)]) {
        let mut item: Item = attributes
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.clone()))
            .collect();
        item.insert("pk".to_owned(), text(pk));
        self.state.lock().unwrap().items.insert(pk.to_owned(), item);
    }

    pub fn item(&self, pk: &str) -> Option<Item> {
        self.state.lock().unwrap().items.get(pk).cloned()
    }

    pub fn attribute(&self, pk: &str, name: &str) -> Option<AttributeValue> {
        self.item(pk)?.get(name).cloned()
    }

    pub fn keys(&self) -> Vec<String> {
        self.state.lock().unwrap().items.keys().cloned().collect()
    }

    /// Every write that reached the table, in order, whether or not its
    /// condition held; a transaction logs its members in order.
    pub fn log(&self) -> Vec<Write> {
        self.state.lock().unwrap().log.clone()
    }

    /// The writes of each request, in order: a single write is a batch of one.
    pub fn batches(&self) -> Vec<Vec<Write>> {
        self.state.lock().unwrap().batches.clone()
    }

    pub fn fail_after(&self, successful_writes: usize) {
        self.state.lock().unwrap().writes_until_outage = Some(successful_writes);
    }

    pub fn recover(&self) {
        self.state.lock().unwrap().writes_until_outage = None;
    }
}

fn outage_check(state: &mut State) -> Result<(), TableError> {
    match &mut state.writes_until_outage {
        Some(0) => Err(TableError::Unavailable("registry unreachable".to_owned())),
        Some(remaining) => {
            *remaining -= 1;
            Ok(())
        }
        None => Ok(()),
    }
}

impl Table for FakeTable {
    async fn get(&self, pk: &str) -> Result<Option<Item>, TableError> {
        Ok(self.item(pk))
    }

    async fn scan_prefix(&self, prefix: &str) -> Result<Vec<Item>, TableError> {
        let state = self.state.lock().unwrap();
        Ok(state
            .items
            .iter()
            .filter(|(pk, _)| pk.starts_with(prefix))
            .map(|(_, item)| item.clone())
            .collect())
    }

    async fn write(&self, write: Write) -> Result<(), TableError> {
        self.transact_inner(vec![write])
    }

    async fn transact(&self, writes: Vec<Write>) -> Result<(), TableError> {
        assert!(
            writes.len() <= MAX_TRANSACTION_ITEMS,
            "DynamoDB refuses a transaction of {} items",
            writes.len()
        );
        let distinct: BTreeSet<&String> = writes.iter().map(|write| &write.pk).collect();
        assert_eq!(
            distinct.len(),
            writes.len(),
            "a transaction may not touch an item twice"
        );
        self.transact_inner(writes)
    }
}

impl FakeTable {
    fn transact_inner(&self, writes: Vec<Write>) -> Result<(), TableError> {
        let mut state = self.state.lock().unwrap();
        state.log.extend(writes.iter().cloned());
        state.batches.push(writes.clone());
        outage_check(&mut state)?;
        for write in &writes {
            check_placeholders(write);
            let existing = state.items.get(&write.pk).cloned().unwrap_or_default();
            if let Some(condition) = &write.condition {
                if !Condition::parse(condition, write).holds(&existing) {
                    return Err(TableError::ConditionFailed { existing });
                }
            }
        }
        for write in writes {
            let existing = state.items.get(&write.pk).cloned().unwrap_or_default();
            match &write.action {
                Action::Put(attributes) => {
                    let mut item = attributes.clone();
                    item.insert("pk".to_owned(), text(&write.pk));
                    state.items.insert(write.pk.clone(), item);
                }
                Action::Delete => {
                    state.items.remove(&write.pk);
                }
                Action::Update(expression) => {
                    let mut item = existing;
                    item.insert("pk".to_owned(), text(&write.pk));
                    apply_update(expression, &write, &mut item);
                    state.items.insert(write.pk.clone(), item);
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Word(String),
    Open,
    Close,
    Comma,
    Equals,
    Less,
}

fn tokens(expression: &str) -> Vec<Token> {
    let mut found = Vec::new();
    let mut word = String::new();
    let flush = |word: &mut String, found: &mut Vec<Token>| {
        if !word.is_empty() {
            found.push(Token::Word(std::mem::take(word)));
        }
    };
    for character in expression.chars() {
        let punctuation = match character {
            '(' => Some(Token::Open),
            ')' => Some(Token::Close),
            ',' => Some(Token::Comma),
            '=' => Some(Token::Equals),
            '<' => Some(Token::Less),
            _ => None,
        };
        match punctuation {
            Some(token) => {
                flush(&mut word, &mut found);
                found.push(token);
            }
            None if character.is_whitespace() => flush(&mut word, &mut found),
            None => word.push(character),
        }
    }
    flush(&mut word, &mut found);
    found
}

fn placeholders(expression: &str, prefix: char) -> BTreeSet<String> {
    tokens(expression)
        .into_iter()
        .filter_map(|token| match token {
            Token::Word(word) if word.starts_with(prefix) => Some(word),
            _ => None,
        })
        .collect()
}

/// A few of DynamoDB's reserved words that an attribute here could be mistaken
/// for; DynamoDB refuses them unless aliased with `#name`.
const RESERVED_WORDS: [&str; 14] = [
    "STATE",
    "NAME",
    "STATUS",
    "DATA",
    "TTL",
    "VALUE",
    "VALUES",
    "KEY",
    "KEYS",
    "TYPE",
    "USER",
    "SIZE",
    "ROLE",
    "TIMESTAMP",
];

fn check_placeholders(write: &Write) {
    let mut expression = write.condition.clone().unwrap_or_default();
    if let Action::Update(update) = &write.action {
        expression.push(' ');
        expression.push_str(update);
    }
    for token in tokens(&expression) {
        if let Token::Word(word) = token {
            assert!(
                !RESERVED_WORDS.contains(&word.to_ascii_uppercase().as_str())
                    || word.starts_with(['#', ':']),
                "`{word}` is a DynamoDB reserved word and needs an alias in {expression}"
            );
        }
    }
    let carried_values: BTreeSet<String> = write.values.keys().cloned().collect();
    assert_eq!(
        placeholders(&expression, ':'),
        carried_values,
        "values used and carried differ in {expression}"
    );
    let carried_names: BTreeSet<String> = write
        .names
        .iter()
        .map(|(placeholder, _)| (*placeholder).to_owned())
        .collect();
    assert_eq!(
        placeholders(&expression, '#'),
        carried_names,
        "names used and carried differ in {expression}"
    );
}

fn attribute_name<'a>(word: &'a str, write: &'a Write) -> &'a str {
    if word.starts_with('#') {
        write
            .names
            .iter()
            .find(|(placeholder, _)| *placeholder == word)
            .map(|(_, attribute)| *attribute)
            .unwrap_or_else(|| panic!("unknown name {word}"))
    } else {
        word
    }
}

fn value<'a>(word: &str, write: &'a Write) -> &'a AttributeValue {
    write
        .values
        .get(word)
        .unwrap_or_else(|| panic!("unknown value {word}"))
}

/// `a AND (b OR c)`: AND binds tighter than OR, parentheses group.
enum Condition {
    Exists(String),
    NotExists(String),
    Equals(String, AttributeValue),
    Less(String, AttributeValue),
    And(Vec<Condition>),
    Or(Vec<Condition>),
}

impl Condition {
    fn parse(expression: &str, write: &Write) -> Self {
        let tokens = tokens(expression);
        let mut position = 0;
        let parsed = Self::parse_or(&tokens, &mut position, write);
        assert_eq!(position, tokens.len(), "trailing tokens in {expression}");
        parsed
    }

    fn parse_or(tokens: &[Token], at: &mut usize, write: &Write) -> Self {
        let mut terms = vec![Self::parse_and(tokens, at, write)];
        while tokens.get(*at) == Some(&Token::Word("OR".to_owned())) {
            *at += 1;
            terms.push(Self::parse_and(tokens, at, write));
        }
        Self::Or(terms)
    }

    fn parse_and(tokens: &[Token], at: &mut usize, write: &Write) -> Self {
        let mut terms = vec![Self::parse_term(tokens, at, write)];
        while tokens.get(*at) == Some(&Token::Word("AND".to_owned())) {
            *at += 1;
            terms.push(Self::parse_term(tokens, at, write));
        }
        Self::And(terms)
    }

    fn parse_term(tokens: &[Token], at: &mut usize, write: &Write) -> Self {
        let first = tokens.get(*at).cloned();
        *at += 1;
        match first {
            Some(Token::Open) => {
                let inner = Self::parse_or(tokens, at, write);
                assert_eq!(tokens.get(*at), Some(&Token::Close));
                *at += 1;
                inner
            }
            Some(Token::Word(word))
                if word == "attribute_exists" || word == "attribute_not_exists" =>
            {
                assert_eq!(tokens.get(*at), Some(&Token::Open));
                let Some(Token::Word(path)) = tokens.get(*at + 1).cloned() else {
                    panic!("{word} needs an attribute");
                };
                assert_eq!(tokens.get(*at + 2), Some(&Token::Close));
                *at += 3;
                let path = attribute_name(&path, write).to_owned();
                if word == "attribute_exists" {
                    Self::Exists(path)
                } else {
                    Self::NotExists(path)
                }
            }
            Some(Token::Word(path)) => {
                let operator = tokens.get(*at).cloned();
                let Some(Token::Word(operand)) = tokens.get(*at + 1).cloned() else {
                    panic!("comparison of {path} needs an operand");
                };
                *at += 2;
                let path = attribute_name(&path, write).to_owned();
                let operand = value(&operand, write).clone();
                match operator {
                    Some(Token::Equals) => Self::Equals(path, operand),
                    Some(Token::Less) => Self::Less(path, operand),
                    other => panic!("unsupported operator {other:?}"),
                }
            }
            other => panic!("unexpected {other:?} in a condition"),
        }
    }

    fn holds(&self, item: &Item) -> bool {
        match self {
            Self::Exists(path) => item.contains_key(path),
            Self::NotExists(path) => !item.contains_key(path),
            Self::Equals(path, operand) => item.get(path) == Some(operand),
            Self::Less(path, operand) => match (item.get(path), operand) {
                (Some(AttributeValue::N(stored)), AttributeValue::N(limit)) => {
                    stored.parse::<f64>().unwrap() < limit.parse::<f64>().unwrap()
                }
                (None, _) => false,
                other => panic!("`<` on {other:?}"),
            },
            Self::And(terms) => terms.iter().all(|term| term.holds(item)),
            Self::Or(terms) => terms.iter().any(|term| term.holds(item)),
        }
    }
}

fn apply_update(expression: &str, write: &Write, item: &mut Item) {
    let tokens = tokens(expression);
    let mut at = 0;
    let mut action = String::new();
    while at < tokens.len() {
        match &tokens[at] {
            Token::Word(word) if matches!(word.as_str(), "SET" | "REMOVE" | "ADD" | "DELETE") => {
                action = word.clone();
                at += 1;
            }
            Token::Comma => at += 1,
            Token::Word(path) => {
                let path = attribute_name(path, write).to_owned();
                at += 1;
                match action.as_str() {
                    "SET" => {
                        assert_eq!(tokens[at], Token::Equals);
                        at += 1;
                        let operand = set_operand(&tokens, &mut at, write, item);
                        item.insert(path, operand);
                    }
                    "REMOVE" => {
                        item.remove(&path);
                    }
                    "ADD" | "DELETE" => {
                        let Token::Word(placeholder) = &tokens[at] else {
                            panic!("{action} needs a value");
                        };
                        at += 1;
                        let AttributeValue::Ss(members) = value(placeholder, write) else {
                            panic!("{action} is only used with string sets");
                        };
                        change_set(item, &path, members, action == "ADD");
                    }
                    other => panic!("update clause {other:?} before {path}"),
                }
            }
            other => panic!("unexpected {other:?} in an update"),
        }
    }
}

fn set_operand(tokens: &[Token], at: &mut usize, write: &Write, item: &Item) -> AttributeValue {
    let Token::Word(word) = &tokens[*at] else {
        panic!("a SET needs an operand");
    };
    *at += 1;
    if word != "if_not_exists" {
        return value(word, write).clone();
    }
    assert_eq!(tokens[*at], Token::Open);
    let (Token::Word(path), Token::Comma, Token::Word(fallback), Token::Close) = (
        &tokens[*at + 1],
        &tokens[*at + 2],
        &tokens[*at + 3],
        &tokens[*at + 4],
    ) else {
        panic!("if_not_exists(path, :value)");
    };
    *at += 5;
    item.get(attribute_name(path, write))
        .cloned()
        .unwrap_or_else(|| value(fallback, write).clone())
}

/// A set that becomes empty disappears, as in DynamoDB.
fn change_set(item: &mut Item, path: &str, members: &[String], add: bool) {
    let mut set: BTreeSet<String> = match item.get(path) {
        Some(AttributeValue::Ss(existing)) => existing.iter().cloned().collect(),
        None => BTreeSet::new(),
        other => panic!("{path} is not a string set: {other:?}"),
    };
    for member in members {
        if add {
            set.insert(member.clone());
        } else {
            set.remove(member);
        }
    }
    if set.is_empty() {
        item.remove(path);
    } else {
        item.insert(
            path.to_owned(),
            AttributeValue::Ss(set.into_iter().collect()),
        );
    }
}
