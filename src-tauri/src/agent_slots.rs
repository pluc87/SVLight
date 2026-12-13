use crate::Result;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

pub const LIMIT: usize = 10;

#[derive(Clone, Default)]
pub struct AgentSlots(Arc<AtomicUsize>);

pub struct AgentSlot(Arc<AtomicUsize>);

impl AgentSlots {
    pub fn reserve(&self) -> Result<AgentSlot> {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < LIMIT).then_some(count + 1)
            })
            .map_err(|_| {
                "Cette fenêtre a atteint la limite de 10 agents. Ferme un fil pour libérer une place.".to_owned()
            })?;
        Ok(AgentSlot(self.0.clone()))
    }
}

impl Drop for AgentSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ten_slots_then_refuse_until_a_slot_is_released() {
        let slots = AgentSlots::default();
        let mut running: Vec<_> = (0..10).map(|_| slots.reserve().unwrap()).collect();
        assert!(slots.reserve().is_err());
        assert!(slots.clone().reserve().is_err());
        assert!(AgentSlots::default().reserve().is_ok());
        running.pop();
        assert!(slots.reserve().is_ok());
    }
}
