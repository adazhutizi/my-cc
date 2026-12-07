use futures_util::{FutureExt, StreamExt};
use my_cc::bus::EventBus;
use my_cc::protocol::{Message, MessageType};
use my_cc::session::terminal_frames;

#[tokio::test]
async fn broadcast_output_to_multiple_subscribers() {
    let bus = EventBus::new(64);
    let mut sub1 = bus.subscribe_output();
    let mut sub2 = bus.subscribe_output();

    bus.send_output(vec![1, 2, 3]);

    let data1 = sub1.try_recv().unwrap();
    let data2 = sub2.try_recv().unwrap();
    assert_eq!(data1.seq, 1);
    assert_eq!(data1.data, vec![1, 2, 3]);
    assert_eq!(data2.seq, 1);
    assert_eq!(data2.data, vec![1, 2, 3]);
}

#[tokio::test]
async fn output_replay_from_full_when_last_seq_zero() {
    let bus = EventBus::new(64);

    bus.send_output(vec![1]);
    bus.send_output(vec![2]);

    let (full, events) = bus.output_replay_from(0);
    assert!(full);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].seq, 1);
    assert_eq!(events[0].data, vec![1]);
    assert_eq!(events[1].seq, 2);
    assert_eq!(events[1].data, vec![2]);
}

#[tokio::test]
async fn output_replay_from_incremental() {
    let bus = EventBus::new(64);

    bus.send_output(vec![1]);
    bus.send_output(vec![2]);
    bus.send_output(vec![3]);

    let (full, events) = bus.output_replay_from(1);
    assert!(!full);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].seq, 2);
    assert_eq!(events[0].data, vec![2]);
    assert_eq!(events[1].seq, 3);
    assert_eq!(events[1].data, vec![3]);
}

#[tokio::test]
async fn output_replay_from_fallback_to_full_when_seq_too_old() {
    let bus = EventBus::new(64);

    bus.send_output(vec![1]);
    bus.send_output(vec![2]);

    let (full, events) = bus.output_replay_from(0);
    assert!(full);
    assert_eq!(events.len(), 2);
}

#[tokio::test]
async fn input_channel_receives_from_multiple_senders() {
    let bus = EventBus::new(64);
    let sender1 = bus.input_sender();
    let sender2 = bus.input_sender();

    sender1.send(vec![1]).await.unwrap();
    sender2.send(vec![2]).await.unwrap();

    let mut rx = bus.take_input_receiver().await.unwrap();
    assert_eq!(rx.recv().await.unwrap(), vec![1]);
    assert_eq!(rx.recv().await.unwrap(), vec![2]);
}

#[tokio::test]
async fn take_input_receiver_returns_none_on_second_call() {
    let bus = EventBus::new(64);
    let _rx = bus.take_input_receiver().await;
    let result = bus.take_input_receiver().await;
    assert!(result.is_none());
}

#[tokio::test]
async fn resize_broadcast() {
    let bus = EventBus::new(64);
    let mut sub = bus.subscribe_resize();

    bus.send_resize(50, 160);

    let (rows, cols) = sub.try_recv().unwrap();
    assert_eq!(rows, 50);
    assert_eq!(cols, 160);
    assert_eq!(bus.current_size(), Some((50, 160)));
}

#[tokio::test]
async fn terminal_streams_join_live_output_at_their_own_replay_boundary() {
    let bus = EventBus::new(8);
    bus.send_resize(24, 80);
    bus.send_output(vec![1]);
    bus.send_output(vec![2]);
    let full = terminal_frames(&bus, 0);
    let resumed = terminal_frames(&bus, 1);
    tokio::pin!(full, resumed);
    // This arrives after subscribing and before either browser finishes its replay.
    bus.send_output(vec![3]);
    for (stream, replay_all) in [(&mut full, true), (&mut resumed, false)] {
        let mut next = || {
            stream
                .next()
                .now_or_never()
                .expect("frame is ready")
                .unwrap()
                .unwrap()
        };
        assert_eq!(next().parse_resize(), Some((24, 80)));
        assert_eq!(next().encode(), Message::replay_mode(replay_all).encode());
        if replay_all {
            assert_eq!(next().parse_output(), Some((1, &[1][..])));
        }
        assert_eq!(next().parse_output(), Some((2, &[2][..])));
        assert_eq!(next().msg_type, MessageType::ReplayEnd);
        assert_eq!(next().parse_output(), Some((3, &[3][..])));
        assert!(stream.next().now_or_never().is_none());
    }
    bus.send_resize(40, 100);
    assert_eq!(
        resumed.next().await.unwrap().unwrap().parse_resize(),
        Some((40, 100))
    );
}

#[test]
fn replay_cursor_from_a_previous_process_starts_a_full_replay() {
    let bus = EventBus::new(8);
    assert!(bus.output_replay_from(50).0);
    bus.send_output(vec![1]);
    let (full, events) = bus.output_replay_from(50);
    assert!(full);
    assert_eq!(events[0].seq, 1);
}
