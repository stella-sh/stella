use std::pin::Pin;
use std::sync::{Arc, Mutex};

use iroh::EndpointId;
use iroh::address_lookup::{AddressLookup, EndpointData, Error, Item};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use tokio_stream::Stream;

use crate::lock;

#[derive(Debug, Default)]
struct Slot {
    mdns: Option<MdnsAddressLookup>,
    last: Option<EndpointData>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct LocalLookup(Arc<Mutex<Slot>>);

impl LocalLookup {
    pub fn is_on(&self) -> bool {
        lock(&self.0).mdns.is_some()
    }

    pub fn turn_on(&self, id: EndpointId, advertise: bool) -> Result<MdnsAddressLookup, String> {
        let mut slot = lock(&self.0);
        if let Some(mdns) = &slot.mdns {
            return Ok(mdns.clone());
        }
        let mdns = MdnsAddressLookup::builder()
            .service_name("stella-p2p")
            .advertise(advertise)
            .build(id)
            .map_err(|e| format!("Local network discovery isn't available here ({e})."))?;
        if let Some(data) = &slot.last {
            mdns.publish(data);
        }
        slot.mdns = Some(mdns.clone());
        Ok(mdns)
    }

    pub fn turn_off(&self) {
        lock(&self.0).mdns = None;
    }
}

impl AddressLookup for LocalLookup {
    fn publish(&self, data: &EndpointData) {
        let mut slot = lock(&self.0);
        slot.last = Some(data.clone());
        if let Some(mdns) = &slot.mdns {
            mdns.publish(data);
        }
    }

    fn resolve(&self, endpoint_id: EndpointId) -> Option<Pin<Box<dyn Stream<Item = Result<Item, Error>> + Send + 'static>>> {
        let mdns = lock(&self.0).mdns.clone()?;
        mdns.resolve(endpoint_id)
    }
}
