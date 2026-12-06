import { Column, Row, Text, useFrame, useState } from "@stella/view";

// 500 rows; every display frame one row's number moves and the header counts the tick.
const N = 500;

export default function Tick500() {
  const [vals, setVals] = useState(() => Array.from({ length: N }, (_, i) => i));
  const [k, setK] = useState(0);
  useFrame(() => {
    setK((x) => x + 1);
    setVals((v) => {
      const n = v.slice();
      const i = (k * 37) % N;
      n[i] = n[i] + 1;
      return n;
    });
  });
  return (
    <Column gap={2} padding={12}>
      <Text variant="title">Tick {k}</Text>
      {vals.map((v, i) => (
        <Row key={i} gap={8}>
          <Text>Row {i}</Text>
          <Text>{v}</Text>
        </Row>
      ))}
    </Column>
  );
}
