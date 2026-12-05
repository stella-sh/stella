import { Column, Row, Text, useInterval, useState } from "@stella/view";

// 60 rows; every 50 ms one row's number moves and the header counts the tick.
const N = 60;

export default function Tick60() {
  const [vals, setVals] = useState(() => Array.from({ length: N }, (_, i) => i));
  const [k, setK] = useState(0);
  useInterval(() => {
    setK((x) => x + 1);
    setVals((v) => {
      const n = v.slice();
      const i = (k * 7) % N;
      n[i] = n[i] + 1;
      return n;
    });
  }, 50);
  return (
    <Column gap={2} padding={12}>
      <Text variant="title">Live {k}</Text>
      {vals.map((v, i) => (
        <Row key={i} gap={8}>
          <Text>Item {i}</Text>
          <Text>{v}</Text>
        </Row>
      ))}
    </Column>
  );
}
