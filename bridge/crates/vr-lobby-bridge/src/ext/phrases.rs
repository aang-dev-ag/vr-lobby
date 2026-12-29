//! What a spoken command sounds like, as a pattern over the words of what was said.
//!
//! ```text
//! [start|open|begin|make] [a] new {session}
//! ```
//!
//! A word stands for itself. `(a|b c)` is one of several ways, `[…]` the same and may be left
//! out, `{name}` any word of a list of that name, `{number}` a number from one to nine, and
//! `{text}`, at the end only, whatever else was said. A pattern has to take the whole of what was
//! said: speech can be misheard, and a sentence that only mentions a command is for the agent.

use std::cell::Cell;
use std::collections::HashMap;

const MAX_PATTERN_CHARS: usize = 200;
const MAX_DEPTH: usize = 4;
/// A pattern that tries more ways than this to take a sentence does not take it.
const MAX_STEPS: u32 = 20_000;
const MAX_TEXT_WORDS: usize = 12;
const NUMBERS: [&str; 9] = [
    "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
];

#[derive(Debug, Clone, PartialEq)]
enum Item {
    Word(String),
    OneOf(Vec<String>),
    Number,
    Text,
    Group {
        ways: Vec<Vec<Item>>,
        optional: bool,
    },
}

/// A pattern, ready to be held against what was said.
#[derive(Debug, Clone, PartialEq)]
pub struct Phrase(Vec<Item>);

/// What a pattern took out of what was said.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Taken {
    /// `{number}`, from 1.
    pub number: Option<usize>,
    /// `{text}`, in lower case and without punctuation.
    pub text: Option<String>,
}

/// The words of what was said, as patterns see them.
pub fn words(said: &str) -> Vec<&str> {
    said.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect()
}

struct Parser<'a> {
    rest: &'a str,
    lists: &'a HashMap<String, Vec<String>>,
}

impl Parser<'_> {
    fn peek(&mut self) -> Option<char> {
        self.rest = self.rest.trim_start();
        self.rest.chars().next()
    }

    fn take(&mut self) {
        let mut chars = self.rest.chars();
        chars.next();
        self.rest = chars.as_str();
    }

    /// Ways apart by `|`, up to a closing bracket or the end.
    fn ways(&mut self, depth: usize) -> Result<Vec<Vec<Item>>, String> {
        let mut ways = vec![Vec::new()];
        loop {
            let way = ways.last_mut().ok_or("no way")?;
            match self.peek() {
                None | Some(')' | ']') => break,
                Some('|') => {
                    self.take();
                    ways.push(Vec::new());
                }
                Some(open @ ('(' | '[')) => {
                    if depth >= MAX_DEPTH {
                        return Err(format!("brackets go at most {MAX_DEPTH} deep"));
                    }
                    self.take();
                    let inner = self.ways(depth + 1)?;
                    let close = if open == '(' { ')' } else { ']' };
                    if self.peek() != Some(close) {
                        return Err(format!("\"{open}\" is not closed"));
                    }
                    self.take();
                    way.push(Item::Group {
                        ways: inner,
                        optional: open == '[',
                    });
                }
                Some('{') => {
                    self.take();
                    let (name, after) = self.rest.split_once('}').ok_or("\"{\" is not closed")?;
                    self.rest = after;
                    way.push(match name.trim() {
                        "number" => Item::Number,
                        "text" => Item::Text,
                        name => {
                            let list = self.lists.get(name);
                            Item::OneOf(
                                list.cloned().ok_or_else(|| {
                                    format!("there is no list of words \"{name}\"")
                                })?,
                            )
                        }
                    });
                }
                Some(c) if c.is_alphanumeric() => {
                    let end = self.rest.find(|c: char| !c.is_alphanumeric());
                    let (word, after) = self.rest.split_at(end.unwrap_or(self.rest.len()));
                    self.rest = after;
                    way.push(Item::Word(word.to_lowercase()));
                }
                Some(c) => return Err(format!("\"{c}\" has no meaning in a pattern")),
            }
        }
        if ways.iter().any(Vec::is_empty) {
            return Err("an empty way: leave it out, or use [ ] for what may be left out".into());
        }
        Ok(ways)
    }
}

/// The fewest words a run of items takes.
fn least(items: &[Item]) -> usize {
    let one = |item: &Item| match item {
        Item::Group { optional: true, .. } => 0,
        Item::Group { ways, .. } => ways.iter().map(|w| least(w)).min().unwrap_or(0),
        _ => 1,
    };
    items.iter().map(one).sum()
}

/// `{text}` takes all that is left, so it can only come last, and not inside brackets.
fn text_is_last(items: &[Item], top: bool) -> bool {
    items.iter().enumerate().all(|(at, item)| match item {
        Item::Text => top && at + 1 == items.len(),
        Item::Group { ways, .. } => ways.iter().all(|w| text_is_last(w, false)),
        _ => true,
    })
}

impl Phrase {
    /// `lists`: the words that `{name}` stands for.
    pub fn parse(pattern: &str, lists: &HashMap<String, Vec<String>>) -> Result<Self, String> {
        if pattern.chars().count() > MAX_PATTERN_CHARS {
            return Err(format!(
                "a pattern has at most {MAX_PATTERN_CHARS} characters"
            ));
        }
        let mut parser = Parser {
            rest: pattern,
            lists,
        };
        let mut ways = parser.ways(0)?;
        if let Some(c) = parser.peek() {
            return Err(format!("\"{c}\" closes nothing"));
        }
        let items = match ways.len() {
            1 => ways.remove(0),
            _ => vec![Item::Group {
                ways,
                optional: false,
            }],
        };
        if least(&items) == 0 {
            return Err("a pattern has to need at least one word".into());
        }
        if !text_is_last(&items, true) {
            return Err("{text} can only be the last of a pattern".into());
        }
        Ok(Self(items))
    }

    /// Whether a number is among what it takes, in every way of saying it or in some.
    pub fn has_number(&self) -> bool {
        fn among(items: &[Item]) -> bool {
            items.iter().any(|item| match item {
                Item::Number => true,
                Item::Group { ways, .. } => ways.iter().any(|w| among(w)),
                _ => false,
            })
        }
        among(&self.0)
    }

    /// What the pattern takes when it takes all of `words`, which are in lower case.
    pub fn take(&self, words: &[&str]) -> Option<Taken> {
        let mut taken = Taken::default();
        let steps = Cell::new(0);
        run(&self.0, words, &mut taken, &steps, &mut |rest, _| {
            rest.is_empty()
        })
        .then_some(taken)
    }
}

fn number(word: &str) -> Option<usize> {
    let spelled = NUMBERS.iter().position(|n| *n == word).map(|i| i + 1);
    spelled.or_else(|| {
        let digit = word.parse().ok();
        digit.filter(|n| (1..=9).contains(n) && word.len() == 1)
    })
}

type Then<'t, 'w> = dyn FnMut(&[&'w str], &mut Taken) -> bool + 't;

/// Whether `items` take a beginning of `words` such that `then` holds for the rest.
fn run<'w>(
    items: &[Item],
    words: &[&'w str],
    taken: &mut Taken,
    steps: &Cell<u32>,
    then: &mut Then<'_, 'w>,
) -> bool {
    steps.set(steps.get() + 1);
    if steps.get() > MAX_STEPS {
        return false;
    }
    let Some((item, after)) = items.split_first() else {
        return then(words, taken);
    };
    let next = words.split_first();
    match item {
        Item::Word(word) => {
            next.is_some_and(|(w, rest)| w == word && run(after, rest, taken, steps, then))
        }
        Item::OneOf(list) => next.is_some_and(|(w, rest)| {
            list.iter().any(|l| l == w) && run(after, rest, taken, steps, then)
        }),
        Item::Number => next.is_some_and(|(w, rest)| {
            let Some(found) = number(w) else { return false };
            let before = taken.number.replace(found);
            let fits = run(after, rest, taken, steps, then);
            if !fits {
                taken.number = before;
            }
            fits
        }),
        Item::Text => {
            if words.is_empty() || words.len() > MAX_TEXT_WORDS {
                return false;
            }
            taken.text = Some(words.join(" "));
            let fits = then(&[], taken);
            if !fits {
                taken.text = None;
            }
            fits
        }
        Item::Group { ways, optional } => {
            for way in ways {
                let fits = run(way, words, taken, steps, &mut |rest, taken| {
                    run(after, rest, taken, steps, then)
                });
                if fits {
                    return true;
                }
            }
            *optional && run(after, words, taken, steps, then)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lists() -> HashMap<String, Vec<String>> {
        HashMap::from([("pet".to_owned(), vec!["cat".to_owned(), "dog".to_owned()])])
    }

    fn take(pattern: &str, said: &str) -> Option<Taken> {
        let said = said.to_lowercase();
        Phrase::parse(pattern, &lists())
            .unwrap()
            .take(&words(&said))
    }

    #[test]
    fn a_pattern_takes_the_whole_of_what_was_said_or_nothing() {
        let pattern = "(feed|walk) [my|the] {pet} [number] {number}";
        assert_eq!(
            take(pattern, "Feed the dog number 3.").unwrap().number,
            Some(3)
        );
        assert_eq!(take(pattern, "walk cat two").unwrap().number, Some(2));
        for said in [
            "feed the dog",
            "please feed the dog 3",
            "feed the dog 3 now",
            "feed the bird 3",
            "feed the dog 12",
            "",
        ] {
            assert_eq!(take(pattern, said), None, "{said}");
        }
        assert!(take("a|b c", "b c").is_some() && take("a|b c", "a c").is_none());
    }

    #[test]
    fn what_else_was_said_is_taken_at_the_end_only() {
        let named = take("call (this|it) {text}", "Call it Boats and Bridges!").unwrap();
        assert_eq!(named.text.as_deref(), Some("boats and bridges"));
        assert_eq!(take("call it {text}", "call it"), None);
        let long = format!("call it {}", "more ".repeat(13));
        assert_eq!(take("call it {text}", &long), None);
    }

    #[test]
    fn patterns_that_could_not_work_are_refused() {
        for (pattern, why) in [
            ("[a] [b]", "at least one word"),
            ("a (b", "not closed"),
            ("a )", "closes nothing"),
            ("a {bird}", "no list"),
            ("{text} a", "last"),
            ("a [{text}] b", "last"),
            ("a | | b", "empty way"),
            ("a * b", "no meaning"),
            ("((((( a )))))", "deep"),
        ] {
            let refused = Phrase::parse(pattern, &lists()).unwrap_err();
            assert!(refused.contains(why), "{pattern}: {refused}");
        }
    }

    #[test]
    fn a_pattern_with_many_ways_gives_up_instead_of_trying_them_all() {
        let pattern = "[a|a a] ".repeat(24) + "b";
        let said = "a ".repeat(60);
        let start = std::time::Instant::now();
        assert_eq!(take(&pattern, &said), None);
        // It gives up after MAX_STEPS steps, well under a millisecond. Trying every way would
        // take longer than anyone waits, so any limit tells the two apart; this one leaves a
        // busy machine room.
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }
}
