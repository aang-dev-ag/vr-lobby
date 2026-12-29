//! The two queues between the page and the agents. Plain data: the hub holds the lock.

use std::collections::VecDeque;

use tokio::sync::oneshot;

/// Player requests that wait for an agent, at most.
pub const MAX_QUEUED_REQUESTS: usize = 50;
/// World notices that wait for `world_events`, at most.
pub const MAX_EVENTS: usize = 500;

struct Waiter<T> {
    id: u64,
    agent: Option<String>,
    tx: oneshot::Sender<T>,
}

struct Item<T> {
    value: T,
    to: Option<String>,
}

/// Player requests on their way to an agent. Every request goes to exactly one caller: one that
/// the player addressed to an agent only to that agent, any other to the caller that has waited
/// longest.
pub struct RequestQueue<T> {
    items: VecDeque<Item<T>>,
    waiting: Vec<Waiter<T>>,
    next_waiter: u64,
    limit: usize,
}

/// What became of a pushed request.
#[derive(Debug)]
pub enum Pushed<T> {
    /// A caller was waiting and has it.
    Delivered,
    Queued,
    /// Queued, and the oldest one had to go.
    Dropped(T),
}

impl<T> RequestQueue<T> {
    pub fn new(limit: usize) -> Self {
        Self {
            items: VecDeque::new(),
            waiting: Vec::new(),
            next_waiter: 0,
            limit,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// Whether `agent` is waiting for a request now.
    pub fn is_waiting(&self, agent: &str) -> bool {
        self.waiting
            .iter()
            .any(|w| w.agent.as_deref() == Some(agent) && !w.tx.is_closed())
    }

    /// Hands a request to a caller that waits for it; gives it back when none does.
    fn deliver(&mut self, mut value: T, to: Option<&str>) -> Result<(), T> {
        while let Some(at) = self
            .waiting
            .iter()
            .position(|w| to.is_none() || w.agent.as_deref() == to)
        {
            match self.waiting.remove(at).tx.send(value) {
                Ok(()) => return Ok(()),
                // It stopped waiting; try the next one.
                Err(back) => value = back,
            }
        }
        Err(value)
    }

    /// `to`: the only agent that may have it.
    pub fn push(&mut self, value: T, to: Option<String>) -> Pushed<T> {
        let Err(value) = self.deliver(value, to.as_deref()) else {
            return Pushed::Delivered;
        };
        self.items.push_back(Item { value, to });
        if self.items.len() <= self.limit {
            return Pushed::Queued;
        }
        match self.items.pop_front() {
            Some(lost) => Pushed::Dropped(lost.value),
            None => Pushed::Queued,
        }
    }

    /// The oldest request `agent` may have.
    pub fn take(&mut self, agent: Option<&str>) -> Option<T> {
        let at = self
            .items
            .iter()
            .position(|i| i.to.is_none() || i.to.as_deref() == agent)?;
        self.items.remove(at).map(|i| i.value)
    }

    /// Waits in line. Give up with [`RequestQueue::cancel`].
    pub fn wait(&mut self, agent: Option<String>) -> (u64, oneshot::Receiver<T>) {
        self.next_waiter += 1;
        let id = self.next_waiter;
        let (tx, rx) = oneshot::channel();
        self.waiting.push(Waiter { id, agent, tx });
        (id, rx)
    }

    /// Stops waiting. A request that was handed over in the meantime is still in the receiver:
    /// put it back with [`RequestQueue::put_back`].
    pub fn cancel(&mut self, id: u64) {
        self.waiting.retain(|w| w.id != id);
    }

    /// Back to the head of the line, or straight to a caller that waits.
    pub fn put_back(&mut self, value: T, to: Option<String>) {
        if let Err(value) = self.deliver(value, to.as_deref()) {
            self.items.push_front(Item { value, to });
        }
    }

    /// Takes out the requests addressed to an agent that has left.
    pub fn forget(&mut self, agent: &str) -> Vec<T> {
        let (lost, kept): (VecDeque<_>, VecDeque<_>) = std::mem::take(&mut self.items)
            .into_iter()
            .partition(|i| i.to.as_deref() == Some(agent));
        self.items = kept;
        lost.into_iter().map(|i| i.value).collect()
    }
}

/// The most recent items; older ones are dropped and counted.
pub struct EventRing<T> {
    items: VecDeque<T>,
    dropped: u64,
    limit: usize,
}

#[derive(Debug, serde::Serialize)]
pub struct Drained<T> {
    pub events: Vec<T>,
    /// Lost since the last drain.
    pub dropped: u64,
    /// Still waiting.
    pub remaining: usize,
}

impl<T> EventRing<T> {
    pub fn new(limit: usize) -> Self {
        Self {
            items: VecDeque::new(),
            dropped: 0,
            limit,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn push(&mut self, item: T) {
        self.items.push_back(item);
        if self.items.len() > self.limit {
            self.items.pop_front();
            self.dropped += 1;
        }
    }

    /// Takes out up to `max` items, oldest first.
    pub fn drain(&mut self, max: usize) -> Drained<T> {
        let count = max.min(self.items.len());
        Drained {
            events: self.items.drain(..count).collect(),
            dropped: std::mem::take(&mut self.dropped),
            remaining: self.items.len(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_addressed_request_goes_to_that_agent_alone() {
        let mut queue = RequestQueue::new(2);
        let (_, mut first) = queue.wait(Some("a1".into()));
        let (_, mut second) = queue.wait(Some("a2".into()));
        assert!(matches!(
            queue.push("to two", Some("a2".into())),
            Pushed::Delivered
        ));
        assert_eq!(second.try_recv().unwrap(), "to two");
        assert!(matches!(queue.push("anyone", None), Pushed::Delivered));
        assert_eq!(first.try_recv().unwrap(), "anyone");

        queue.push("for three", Some("a3".into()));
        queue.push("next", None);
        assert_eq!(queue.take(Some("a1")), Some("next"));
        assert_eq!(queue.take(Some("a1")), None);
        assert_eq!(queue.forget("a3"), vec!["for three"]);
    }

    #[test]
    fn a_caller_that_left_is_passed_over_and_a_full_queue_drops_the_oldest() {
        let mut queue = RequestQueue::new(1);
        let (_, gone) = queue.wait(None);
        drop(gone);
        assert!(matches!(queue.push(1, None), Pushed::Queued));
        assert!(matches!(queue.push(2, None), Pushed::Dropped(1)));
        queue.put_back(1, None);
        assert_eq!(queue.take(None), Some(1));
    }

    #[test]
    fn events_past_the_limit_are_counted() {
        let mut ring = EventRing::new(2);
        for n in 0..5 {
            ring.push(n);
        }
        let drained = ring.drain(1);
        assert_eq!(
            (drained.events, drained.dropped, drained.remaining),
            (vec![3], 3, 1)
        );
        assert_eq!(ring.drain(10).dropped, 0);
    }
}
