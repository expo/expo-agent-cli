import { Stack } from 'expo-router';

export default function RootLayout() {
  return (
    <Stack>
      <Stack.Screen
        name="sheet"
        options={{ presentation: 'formSheet', sheetAllowedDetents: [0.5] }}
      />
    </Stack>
  );
}
