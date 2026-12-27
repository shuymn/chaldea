import CoreGraphics

struct ChromeRegions: Equatable, Decodable {
    struct Box: Equatable, Decodable {
        var x, y, width, height: Double

        func contains(_ point: CGPoint) -> Bool {
            CGRect(x: x, y: y, width: width, height: height).contains(point)
        }
    }

    enum Press {
        case content
        case drag
        case activation
    }

    var dragRegions: [Box] = []
    var interactiveRegions: [Box] = []
    var guardedRegions: [Box] = []

    func press(at point: CGPoint, isKeyWindow: Bool) -> Press {
        let within = { (boxes: [Box]) in boxes.contains { $0.contains(point) } }
        if !isKeyWindow, within(guardedRegions) {
            return .activation
        }
        return within(dragRegions) && !within(interactiveRegions) ? .drag : .content
    }
}
